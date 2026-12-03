// NEXUS plans (ADR-035): one task over several capabilities.
// A plan is an explicit DAG of steps. Each step is one capability with its input, and any string value of the
// form {"$ref":"<step>.<path>"} (or {"$ref":"$task.<path>"} for the job's own input) is wired from an earlier
// step's output. This module owns two things and nothing else:
//   validatePlan()  — everything that can be known before running is checked before anything runs, and every
//                     error is returned at once. A plan that fails at step three has already spent money.
//   executePlan()   — dependency order, independent steps in parallel (bounded), dependents aborted when a
//                     producer fails, and every step's outcome kept.
// Execution itself goes through the caller's `runStep`, which drives the core's existing execution path, so
// policy, trust and evidence are the same as for a single job. Nothing here mocks anything.
import { validate } from './lib/validate.mjs';

export const MAX_STEPS = 10;
export const MAX_PARALLEL = 4;
export const LEVEL_ORDER = ['claimed', 'detected', 'tested', 'executed'];
export const MIN_LEVEL = 'tested';

const isRef = (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && typeof v.$ref === 'string';
const walkRefs = function* (v, path = '') {
  if (isRef(v)) { yield [path, v.$ref]; return; }
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) yield* walkRefs(v[i], `${path}/${i}`); return; }
  if (v && typeof v === 'object') for (const k of Object.keys(v)) yield* walkRefs(v[k], `${path}/${k}`);
};
const getPath = (o, parts) => parts.reduce((a, k) => (a == null ? undefined : a[k]), o);
/** A copy of `input` with refs removed (for validating the literal part against the schema). */
const stripRefs = (v) => {
  if (isRef(v)) return undefined;
  if (Array.isArray(v)) return v.map(stripRefs);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) { const s = stripRefs(x); if (s !== undefined) out[k] = s; }
    return out;
  }
  return v;
};
const schemaHas = (schema, parts) => {
  let cur = schema;
  for (const k of parts) {
    if (!cur || cur.type !== 'object' || !cur.properties || !(k in cur.properties)) return false;
    cur = cur.properties[k];
  }
  return true;
};

/**
 * Validate a plan against the live catalogue.
 * @param {Array} steps  [{ id, capability, input }]
 * @param {{catalogue: Array, minLevel?: string}} opts  catalogue = items from GET /v1/capabilities
 * @returns {{ok:true, steps:Array, layers:string[][], deps:Object} | {ok:false, errors:string[]}}
 */
export function validatePlan(steps, { catalogue = [], minLevel = MIN_LEVEL } = {}) {
  const errors = [];
  // Evidence level is recorded, not enforced: the core decides what it will run (ADR-033 made the same
  // correction for single routing). A plan step below the floor still runs, and the job says what it is worth.
  const warnings = [];
  if (!Array.isArray(steps) || !steps.length) return { ok: false, errors: ['a plan needs at least one step'] };
  if (steps.length > MAX_STEPS) return { ok: false, errors: [`a plan has ${steps.length} steps; the limit is ${MAX_STEPS}`] };

  const byKey = new Map((catalogue || []).map((c) => [c.key, c]));
  const byId = new Map();
  for (const s of steps) {
    if (!s || typeof s !== 'object') { errors.push('every step must be an object with id, capability and input'); continue; }
    if (typeof s.id !== 'string' || !s.id.trim()) { errors.push('every step needs a non-empty id'); continue; }
    if (byId.has(s.id)) { errors.push(`duplicate step id "${s.id}"`); continue; }
    byId.set(s.id, s);
  }
  if (errors.length) return { ok: false, errors };

  const deps = {};
  for (const s of steps) {
    const cap = byKey.get(s.capability);
    deps[s.id] = new Set();
    if (!cap) { errors.push(`${s.id}: unknown capability "${s.capability}"`); continue; }
    const level = cap.evidence_level ?? cap.trust_level ?? 'claimed';
    if (LEVEL_ORDER.indexOf(level) < LEVEL_ORDER.indexOf(minLevel)) {
      warnings.push(`${s.id}: ${s.capability} is at evidence level "${level}", below "${minLevel}": its result is not evidence-backed`);
    }
    const input = s.input ?? {};
    for (const [at, ref] of walkRefs(input)) {
      const [target, ...parts] = ref.split('.');
      if (target === '$task') continue;                 // the job's own input, resolved at run time
      if (!byId.has(target)) { errors.push(`${s.id}: ${at} points at unknown step "${target}"`); continue; }
      if (target === s.id) { errors.push(`${s.id}: ${at} points at itself`); continue; }
      deps[s.id].add(target);
      const producer = byKey.get(byId.get(target).capability);
      if (producer && parts.length && !schemaHas(producer.output_schema, parts)) {
        errors.push(`${s.id}: ${at} reads "${parts.join('.')}", which ${producer.key} does not declare in its output schema`);
      }
    }
    // Literal inputs are checked now; ref'd fields are checked when their value arrives.
    const required = (cap.input_schema?.required || []).filter((k) => !(input[k] && isRef(input[k])));
    const literalErrors = validate({ ...cap.input_schema, required }, stripRefs(input));
    for (const e of literalErrors) errors.push(`${s.id}: ${e}`);
  }

  // Topological layers; a plan that never empties has a cycle.
  const layers = [];
  const done = new Set();
  let left = steps.map((s) => s.id);
  while (left.length) {
    const layer = left.filter((id) => [...deps[id]].every((d) => done.has(d)));
    if (!layer.length) { errors.push(`dependency cycle among: ${left.join(', ')}`); break; }
    layers.push(layer);
    layer.forEach((id) => done.add(id));
    left = left.filter((id) => !done.has(id));
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, steps, layers, deps: Object.fromEntries(Object.entries(deps).map(([k, v]) => [k, [...v]])), warnings };
}

/**
 * Run a validated plan. `runStep(step, input)` must return
 *   { status:'succeeded'|'failed'|..., result, error?, execution_id?, runtime? }
 * and is called once per step, in dependency order.
 * @returns {{status:'succeeded'|'failed', steps:Array, result:any, failed_step:string|null}}
 */
export async function executePlan({ steps, layers, deps = {}, taskInput = {} }, runStep) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const out = new Map();      // id -> step record
  const outputs = new Map();  // id -> result

  const resolve = (value, stepId) => {
    if (isRef(value)) {
      const [target, ...parts] = value.$ref.split('.');
      if (target === '$task') return getPath(taskInput, parts);
      const produced = outputs.get(target);
      const got = parts.length ? getPath(produced, parts) : produced;
      if (got === undefined) throw Object.assign(new Error(`${stepId}: "${value.$ref}" resolved to nothing`), { code: 'REF_UNRESOLVED' });
      return got;
    }
    if (Array.isArray(value)) return value.map((v) => resolve(v, stepId));
    if (value && typeof value === 'object') {
      const copy = {};
      for (const [k, v] of Object.entries(value)) copy[k] = resolve(v, stepId);
      return copy;
    }
    return value;
  };

  for (const layer of layers) {
    for (let i = 0; i < layer.length; i += MAX_PARALLEL) {
      const chunk = layer.slice(i, i + MAX_PARALLEL);
      await Promise.all(chunk.map(async (id) => {
        const step = byId.get(id);
        // A step whose producer did not succeed is aborted, not run against a missing value.
        const failedDep = (deps[id] || []).find((k) => out.get(k)?.status !== 'succeeded');
        if (failedDep) {
          out.set(id, { id, capability: step.capability, status: 'skipped', error: { code: 'DEPENDENCY_FAILED', message: `step "${failedDep}" did not succeed` }, result: null, execution_id: null, runtime: null });
          return;
        }
        let input;
        try {
          input = resolve(step.input ?? {}, id);
        } catch (e) {
          out.set(id, { id, capability: step.capability, status: 'failed', error: { code: e.code || 'REF_UNRESOLVED', message: String(e.message).slice(0, 300) }, result: null, execution_id: null, runtime: null, input_resolved: null });
          return;
        }
        const r = await runStep(step, input);
        const record = {
          id,
          capability: step.capability,
          status: r.status,
          result: r.result ?? null,
          error: r.error ?? null,
          execution_id: r.execution_id ?? null,
          runtime: r.runtime ?? null,
          input_resolved: input,
        };
        out.set(id, record);
        if (r.status === 'succeeded') outputs.set(id, r.result);
      }));
    }
  }

  const records = steps.map((s) => out.get(s.id));
  const failed = records.find((r) => r.status !== 'succeeded');
  const last = records[records.length - 1];
  return {
    status: failed ? 'failed' : 'succeeded',
    steps: records,
    result: failed ? null : last?.result ?? null,
    failed_step: failed ? failed.id : null,
  };
}
