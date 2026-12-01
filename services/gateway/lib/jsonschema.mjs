// Small offline JSON Schema (2020-12 subset) validator for NEXUS's own contract schema. Keywords supported are exactly those the manifest
// schema uses; any other validation keyword is reported as an error, never ignored. Parity with the Python `jsonschema` verdicts is
// tested on every case in services/core/contracts/manifest_cases.json (tests/jsonschema_parity.mjs, run in CI).
const IGNORED = new Set(['$schema', '$id', '$defs', 'title', 'description', 'default', 'examples']);
const KNOWN = new Set([...IGNORED, '$ref', 'type', 'const', 'enum', 'required', 'properties', 'additionalProperties', 'items', 'minItems', 'maxItems', 'minLength', 'maxLength', 'minimum', 'maximum', 'pattern', 'propertyNames', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else']);
const typeOk = (t, v) => t === 'object' ? v !== null && typeof v === 'object' && !Array.isArray(v) : t === 'array' ? Array.isArray(v) : t === 'string' ? typeof v === 'string' : t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' : t === 'boolean' ? typeof v === 'boolean' : t === 'null' ? v === null : false;
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export function check(root, schema, v, path = '#', depth = 0) {
  if (depth > 40) return [`${path}: schema nesting too deep`];
  if (schema === true || schema === undefined) return []; if (schema === false) return [`${path}: not allowed`];
  const e = [];
  for (const k of Object.keys(schema)) if (!KNOWN.has(k)) e.push(`${path}: unsupported schema keyword ${k}`);
  if (schema.$ref) {
    const m = /^#\/\$defs\/([\w-]+)$/.exec(schema.$ref); const target = m && root.$defs?.[m[1]];
    if (!target) return [...e, `${path}: unresolved $ref ${schema.$ref}`];
    e.push(...check(root, target, v, path, depth + 1));
  }
  const sub = (s, val = v, p = path) => check(root, s, val, p, depth + 1);
  if (schema.type !== undefined && !(Array.isArray(schema.type) ? schema.type : [schema.type]).some((t) => typeOk(t, v))) return [...e, `${path}: expected ${schema.type}`];
  if ('const' in schema && !eq(schema.const, v)) e.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((x) => eq(x, v))) e.push(`${path}: not in enum`);
  if (typeof v === 'string') {
    if (schema.minLength != null && [...v].length < schema.minLength) e.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.maxLength != null && [...v].length > schema.maxLength) e.push(`${path}: longer than ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(v)) e.push(`${path}: does not match pattern`);
  }
  if (typeof v === 'number') { if (schema.minimum != null && v < schema.minimum) e.push(`${path}: below ${schema.minimum}`); if (schema.maximum != null && v > schema.maximum) e.push(`${path}: above ${schema.maximum}`); }
  if (Array.isArray(v)) {
    if (schema.minItems != null && v.length < schema.minItems) e.push(`${path}: fewer than ${schema.minItems} items`);
    if (schema.maxItems != null && v.length > schema.maxItems) e.push(`${path}: more than ${schema.maxItems} items`);
    if (schema.items) v.forEach((x, i) => e.push(...sub(schema.items, x, `${path}/${i}`)));
  }
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    for (const r of schema.required || []) if (!(r in v)) e.push(`${path}: missing required property ${r}`);
    const props = schema.properties || {};
    for (const [k, x] of Object.entries(v)) {
      if (schema.propertyNames) e.push(...sub(schema.propertyNames, k, `${path}/<name ${k}>`));
      if (k in props) e.push(...sub(props[k], x, `${path}/${k}`));
      else if (schema.additionalProperties === false) e.push(`${path}: additional property ${k} not allowed`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') e.push(...sub(schema.additionalProperties, x, `${path}/${k}`));
    }
  }
  for (const s of schema.allOf || []) e.push(...sub(s));
  if (schema.anyOf && !schema.anyOf.some((s) => sub(s).length === 0)) e.push(`${path}: matches none of anyOf`);
  if (schema.oneOf) { const n = schema.oneOf.filter((s) => sub(s).length === 0).length; if (n !== 1) e.push(`${path}: must match exactly one of oneOf (matched ${n})`); }
  if (schema.not && sub(schema.not).length === 0) e.push(`${path}: matches a forbidden schema`);
  if (schema.if) { if (sub(schema.if).length === 0) { if (schema.then) e.push(...sub(schema.then)); } else if (schema.else) e.push(...sub(schema.else)); }
  return e;
}
export const validateAgainst = (schema, v) => check(schema, schema, v);
