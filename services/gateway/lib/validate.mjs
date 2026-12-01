// Validator for the JSON Schema subset NEXUS enforces (same keyword set as the manifest `subschema`).
// Returns a list of error strings; empty list = valid. Unknown keywords are rejected, never ignored.
const ALLOWED = new Set(['type', 'properties', 'required', 'additionalProperties', 'enum', 'minLength', 'maxLength', 'minimum', 'maximum', 'items', 'maxItems', 'description', 'title']);
export function validate(schema, v, path = '$', depth = 0) {
  if (depth > 100) return [`${path}: nesting deeper than 100 refused`];
  const e = [];
  for (const k of Object.keys(schema)) if (!ALLOWED.has(k)) e.push(`${path}: unsupported schema keyword ${k}`);
  const t = schema.type;
  const isInt = Number.isInteger(v);
  const ok = t === 'object' ? v && typeof v === 'object' && !Array.isArray(v) : t === 'array' ? Array.isArray(v) : t === 'string' ? typeof v === 'string' : t === 'integer' ? isInt : t === 'number' ? typeof v === 'number' : t === 'boolean' ? typeof v === 'boolean' : false;
  if (!ok) return [...e, `${path}: expected ${t}`];
  if (schema.enum && !schema.enum.includes(v)) e.push(`${path}: not in enum`);
  if (t === 'string') { if (schema.minLength != null && v.length < schema.minLength) e.push(`${path}: shorter than ${schema.minLength}`); if (schema.maxLength != null && v.length > schema.maxLength) e.push(`${path}: longer than ${schema.maxLength}`); }
  if (t === 'integer' || t === 'number') { if (schema.minimum != null && v < schema.minimum) e.push(`${path}: below ${schema.minimum}`); if (schema.maximum != null && v > schema.maximum) e.push(`${path}: above ${schema.maximum}`); }
  if (t === 'array') { if (schema.maxItems != null && v.length > schema.maxItems) e.push(`${path}: more than ${schema.maxItems} items`); if (schema.items) v.forEach((x, i) => e.push(...validate(schema.items, x, `${path}[${i}]`, depth + 1))); }
  if (t === 'object') {
    for (const r of schema.required || []) if (!(r in v)) e.push(`${path}: missing ${r}`);
    const props = schema.properties || {};
    for (const [k, x] of Object.entries(v)) { if (props[k]) e.push(...validate(props[k], x, `${path}.${k}`, depth + 1)); else if (schema.additionalProperties === false) e.push(`${path}: unexpected property ${k}`); }
  }
  return e;
}
