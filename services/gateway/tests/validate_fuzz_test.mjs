// Real fuzz test for the gateway's schema validator (lib/validate.mjs): deterministic-seeded random schemas and
// values. Checks the invariants that make the validator safe to face untrusted manifests:
//  1. never throws (any exception is a crash = FAIL),
//  2. deterministic (same input -> same errors),
//  3. unsupported keywords are ALWAYS reported, never silently ignored,
//  4. values built to satisfy a schema pass it; values of the wrong primitive type fail it,
//  5. adversarial deep nesting does not crash the process.
// No dependencies, no mocks: this exercises the real validator directly.
import { validate } from '../lib/validate.mjs';

const mulberry32 = (a) => () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const rnd = mulberry32(0x5eed1234);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const TYPES = ['object', 'array', 'string', 'integer', 'number', 'boolean'];
const SUBSET = ['type', 'properties', 'required', 'additionalProperties', 'enum', 'minLength', 'maxLength', 'minimum', 'maximum', 'items', 'maxItems', 'description', 'title'];
const BAD_KEYS = ['pattern', 'const', '$ref', 'format', 'oneOf', 'anyOf', 'allOf', 'patternProperties', 'nullable', 'readOnly', 'minimumExclusive', 'dependencies'];

function randValue(depth) {
  if (depth <= 0) return pick([null, true, false, 0, 1, -7, 3.5, '', 'x', 'hello world', 'َشسي', 'a'.repeat(200)]);
  switch (Math.floor(rnd() * 8)) {
    case 0: return null;
    case 1: return rnd() < 0.5;
    case 2: return Math.floor(rnd() * 2000) - 1000;
    case 3: return rnd() * 100 - 50;
    case 4: return pick(['', 'a', 'abc', 'hello world', 'َشسي نص', 'x'.repeat(Math.floor(rnd() * 300)), '0', 'null']);
    case 5: return Array.from({ length: Math.floor(rnd() * 5) }, () => randValue(depth - 1));
    default: { const o = {}; const n = Math.floor(rnd() * 5); for (let i = 0; i < n; i++) o[pick(['a', 'b', 'c', 'k' + i, 'َش'])] = randValue(depth - 1); return o; }
  }
}
function randSchema(depth) {
  const s = { type: pick(TYPES) };
  if (rnd() < 0.2) delete s.type;
  const t = s.type;
  if (rnd() < 0.25) s.description = 'fuzz';
  if (t === 'string') { if (rnd() < 0.6) s.minLength = Math.floor(rnd() * 10); if (rnd() < 0.6) s.maxLength = s.minLength != null ? s.minLength + Math.floor(rnd() * 50) : Math.floor(rnd() * 50); if (rnd() < 0.2) s.enum = ['a', 'bb', 'ccc']; }
  if (t === 'integer' || t === 'number') { if (rnd() < 0.6) s.minimum = Math.floor(rnd() * 100) - 50; if (rnd() < 0.6) s.maximum = (s.minimum ?? 0) + Math.floor(rnd() * 200); }
  if (t === 'array') { if (depth > 0 && rnd() < 0.7) s.items = randSchema(depth - 1); if (rnd() < 0.5) s.maxItems = Math.floor(rnd() * 6); }
  if (t === 'object' && depth > 0) {
    if (rnd() < 0.8) { s.properties = {}; const ks = ['a', 'b', 'c'].slice(0, 1 + Math.floor(rnd() * 3)); for (const k of ks) s.properties[k] = randSchema(depth - 1); if (rnd() < 0.6) s.required = ks.slice(0, Math.floor(rnd() * (ks.length + 1))); }
    if (rnd() < 0.4) s.additionalProperties = rnd() < 0.5;
  }
  return s;
}
const UNSAT = Symbol('unsatisfiable');
const typesEverywhere = (s) => !s || typeof s !== 'object' ? true : (s.type !== undefined)
  && Object.values(s.properties ?? {}).every(typesEverywhere) && (s.items === undefined || typesEverywhere(s.items));
function buildValid(s) {
  if (s.enum) {
    const okEnum = s.enum.filter((v) => s.type === 'string' ? (s.minLength == null || v.length >= s.minLength) && (s.maxLength == null || v.length <= s.maxLength) : true);
    if (!okEnum.length) throw UNSAT;
    return okEnum[0];
  }
  switch (s.type) {
    case 'string': { const len = Math.max(s.minLength ?? 1, 1); return 'x'.repeat(Math.min(len, (s.maxLength ?? len))); }
    case 'integer': return Math.max(s.minimum ?? 0, Number.isSafeInteger(s.minimum) ? s.minimum : 0);
    case 'number': return s.minimum ?? 0;
    case 'boolean': return true;
    case 'array': return Array.from({ length: Math.min(1, s.maxItems ?? 1) }, () => buildValid(s.items ?? { type: 'string' }));
    case 'object': { const o = {}; for (const k of s.required ?? []) o[k] = buildValid(s.properties?.[k] ?? { type: 'string' }); return o; }
    default: return null;
  }
}
const deep = (n) => {
  let s = { type: 'string' }, v = 'leaf';
  for (let i = 0; i < n; i++) { s = { type: 'object', properties: { n: s }, required: ['n'], additionalProperties: false }; v = { n: v }; }
  return { s, v };
};

let n = 0, f = 0; const fails = [];
const t = (name, ok, d = '') => { n++; if (!ok) { f++; if (fails.length < 8) fails.push(`${name} ${d}`); } };

const N1 = 20000;
let threw = 0, nondet = 0;
for (let i = 0; i < N1; i++) {
  const s = randSchema(4); const v = randValue(4);
  let e1, threwNow = false;
  try { e1 = validate(s, v); } catch (e) { threw++; threwNow = true; if (fails.length < 8) fails.push(`THROW on ${JSON.stringify(s).slice(0, 120)} / ${JSON.stringify(v).slice(0, 80)}: ${e.message}`); }
  if (threwNow) continue;
  const e2 = validate(s, v);
  if (JSON.stringify(e1) !== JSON.stringify(e2)) nondet++;
}
t(`fuzz ${N1} random schema/value pairs: zero crashes`, threw === 0, `${threw} throws`);
t(`fuzz ${N1} pairs: fully deterministic`, nondet === 0, `${nondet} nondeterministic`);

const N2 = 8000; let missed = 0;
for (let i = 0; i < N2; i++) {
  const s = randSchema(4); const bad = pick(BAD_KEYS); s[bad] = bad === 'const' ? 1 : bad === 'pattern' ? '^a$' : true;
  let e; try { e = validate(s, randValue(3)); } catch { missed++; continue; }
  if (!e.some((x) => x.includes('unsupported schema keyword'))) missed++;
}
t(`fuzz ${N2} injected unsupported keywords: all reported, none silently ignored`, missed === 0, `${missed} missed/crashed`);

const N3 = 8000; let badPass = 0, badSat = 0;
for (let i = 0; i < N3; i++) {
  const s = randSchema(3);
  if (!s.type || !typesEverywhere(s)) continue;
  let sat; try { sat = buildValid(s); } catch (err) { if (err === UNSAT) continue; throw err; }
  let e; try { e = validate(s, sat); } catch (err) { badSat++; continue; }
  if (e.length) { badSat++; if (fails.length < 8) fails.push(`satisfier rejected: ${JSON.stringify(s).slice(0, 140)} -> ${e[0]}`); }
  const wrong = s.type === 'string' ? 42 : s.type === 'object' ? 'str' : s.type === 'array' ? {} : s.type === 'boolean' ? 1 : 'str';
  const e2 = validate(s, wrong);
  if (e2.length === 0 && !(s.enum && s.enum.includes(wrong))) badPass++;
}
t(`fuzz ${N3} schemas: generated satisfiers always pass`, badSat === 0, `${badSat} rejected`);
t(`fuzz ${N3} schemas: wrong primitive type always fails`, badPass === 0, `${badPass} wrongly passed`);

for (const d of [100, 1000, 5000, 20000]) {
  const { s, v } = deep(d);
  let crash = '', errs;
  try { errs = validate(s, v); } catch (e) { crash = e.message; }
  t(`deep nesting depth ${d}: no stack crash`, crash === '', crash);
}
const { s: ds, v: dv } = deep(5000);
t('deep nesting is refused as a clean validation error, not ignored', validate(ds, dv).some((e) => e.includes('nesting deeper than')), JSON.stringify(validate(ds, dv)).slice(0, 120));
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
if (fails.length) console.log('FAILURES:\n' + fails.join('\n'));
process.exit(f ? 1 : 0);
