// NEXUS planner/orchestrator (MVP-5). Deterministic: no LLM. A plan is an explicit DAG of capability calls.
// step: { id, capability, input }, where any string value in `input` of the form {"$ref":"<stepId>.<path>"} is wired from an earlier step's output.
// plan(): validates BEFORE executing anything: unknown capability, level < tested, cycles, forward/unknown refs, refs to fields
// absent from the producer's output_schema, and literal inputs that violate the consumer's input_schema (ref'd fields are checked at run time).
// run(): executes in dependency order (independent steps in parallel, bounded), validates each resolved input, aborts dependents on failure.
import { validate } from './lib/validate.mjs';
import { LEVELS } from './gateway.mjs';
const MAX_STEPS = 20, MAX_PARALLEL = 4;
// Only runtime-level failures are retried (never invalid input, unverified capability, schema or sha mismatches: those are deterministic).
const RETRYABLE = new Set(['failed', 'timeout']);
// Field aliases for goal planning: consumer field -> producer output fields that mean the same thing.
// (consumer field with no declared type/constraints imposes nothing: any producer shape satisfies it.)
const ALIASES = { ref: ['commit_sha'] };
// A producer output field may feed a consumer input field only when its declared shape always satisfies the
// consumer's declared shape: same type, and every constraint the consumer declares is met or tightened by the
// producer. Same NAME alone is not enough (a same-named field of the wrong type failed only at run time before).
const tighter = (pv, cv, dir) => pv == null || cv == null || (dir === 'min' ? pv >= cv : pv <= cv);
export const fieldCompatible = (c, p) => {
  if (!c || !p || !p.type) return false;
  if (c.type && c.type !== p.type) return false;
  if (c.pattern && c.pattern !== p.pattern) return false;
  for (const [k, dir] of [['minLength', 'min'], ['maxLength', 'max'], ['minimum', 'min'], ['maximum', 'max'], ['minItems', 'min'], ['maxItems', 'max']]) {
    if (c[k] != null && (p[k] == null || !tighter(p[k], c[k], dir))) return false;
  }
  return true;
};
const isRef = (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && typeof v.$ref === 'string';
function* refs(v, p = '') { if (isRef(v)) yield [p, v.$ref]; else if (Array.isArray(v)) for (let i = 0; i < v.length; i++) yield* refs(v[i], `${p}/${i}`); else if (v && typeof v === 'object') for (const k of Object.keys(v)) yield* refs(v[k], `${p}/${k}`); }
const schemaHas = (s, path) => { let cur = s; for (const k of path) { if (!cur || cur.type !== 'object' || !cur.properties || !(k in cur.properties)) return false; cur = cur.properties[k]; } return true; };
const get = (o, path) => path.reduce((a, k) => (a == null ? undefined : a[k]), o);
const setIn = (o, p, val) => { const ks = p.split('/').slice(1); let c = o; for (const k of ks.slice(0, -1)) c = c[k]; c[ks.at(-1)] = val; };
const stripRefs = (v) => isRef(v) ? undefined : Array.isArray(v) ? v.map(stripRefs) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stripRefs(x)]).filter(([, x]) => x !== undefined)) : v;

export class Planner {
  constructor(gw, { minLevel = 'tested' } = {}) { this.gw = gw; this.minLevel = minLevel; }
  async plan(steps) {
    const errors = []; const ids = new Set(); const byId = {};
    if (!Array.isArray(steps) || !steps.length) return { ok: false, errors: ['plan needs at least one step'] };
    if (steps.length > MAX_STEPS) return { ok: false, errors: [`plan has ${steps.length} steps; max ${MAX_STEPS}`] };
    for (const s of steps) { if (!s.id || ids.has(s.id)) errors.push(`duplicate or missing step id ${s.id}`); ids.add(s.id); byId[s.id] = s; }
    const deps = {};
    for (const s of steps) {
      let c; try { c = this.gw.describe(s.capability); } catch { errors.push(`${s.id}: unknown capability ${s.capability}`); continue; }
      const lvl = await this.gw.levelOf(c); // the core's answer, not the gateway's copy of it
      if (LEVELS.indexOf(lvl) < LEVELS.indexOf(this.minLevel)) errors.push(`${s.id}: ${s.capability} is ${lvl}; needs ${this.minLevel}+`);
      deps[s.id] = new Set();
      for (const [at, ref] of refs(s.input ?? {})) {
        const [sid, ...path] = ref.split('.');
        if (!byId[sid]) { errors.push(`${s.id}: ref ${ref} points to unknown step`); continue; }
        if (sid === s.id) { errors.push(`${s.id}: ref to itself`); continue; }
        deps[s.id].add(sid);
        try { const pc = this.gw.describe(byId[sid].capability); if (path.length && !schemaHas(pc.output_schema, path)) errors.push(`${s.id}: ${ref} is not in ${pc.key} output_schema`); } catch { /* reported above */ }
      }
      const lit = validate({ ...c.input_schema, required: (c.input_schema.required || []).filter((k) => !(s.input && isRef(s.input[k]))) }, stripRefs(s.input ?? {}));
      for (const e of lit) errors.push(`${s.id}: ${typeof e === 'string' ? e : JSON.stringify(e)}`);
    }
    // topological layers (also detects cycles)
    const layers = []; const done = new Set(); let left = steps.filter((s) => deps[s.id]);
    while (left.length) { const layer = left.filter((s) => [...deps[s.id]].every((d) => done.has(d))); if (!layer.length) { errors.push('dependency cycle among: ' + left.map((s) => s.id).join(',')); break; } layers.push(layer.map((s) => s.id)); layer.forEach((s) => done.add(s.id)); left = left.filter((s) => !done.has(s.id)); }
    return errors.length ? { ok: false, errors } : { ok: true, layers, steps, deps: Object.fromEntries(Object.entries(deps).map(([k, v]) => [k, [...v]])) };
  }
  async run(steps) {
    const p = await this.plan(steps); if (!p.ok) return { ok: false, phase: 'plan', errors: p.errors, executed: 0 };
    const byId = Object.fromEntries(steps.map((s) => [s.id, s])); const out = {}; const trace = []; let failed = null;
    for (const layer of p.layers) {
      for (let i = 0; i < layer.length; i += MAX_PARALLEL) {
        await Promise.all(layer.slice(i, i + MAX_PARALLEL).map(async (id) => {
          const s = byId[id];
          if (failed) { trace.push({ step: id, capability: s.capability, status: 'skipped', reason: `aborted after ${failed}` }); return; }
          const input = JSON.parse(JSON.stringify(s.input ?? {}));
          for (const [at, ref] of refs(s.input ?? {})) { const [sid, ...path] = ref.split('.'); const v = get(out[sid], path); if (v === undefined) { failed = id; trace.push({ step: id, capability: s.capability, status: 'failed', error: { code: 'unresolved_ref', ref } }); return; } setIn(input, at, v); }
          let r = await this.gw.invoke(s.capability, input); let attempts = 1;
          while (!r.ok && attempts <= Math.min(s.retries ?? 0, 2) && RETRYABLE.has(r.error?.code)) { attempts++; r = await this.gw.invoke(s.capability, input); }
          trace.push({ step: id, capability: s.capability, status: r.ok ? 'succeeded' : 'failed', attempts, error: r.error ?? null, run_url: r.execution?.run_url ?? null, execution_id: r.execution?.execution_id ?? null });
          if (r.ok) out[id] = r.output; else failed = failed || id;
        }));
      }
    }
    return { ok: !failed, phase: 'run', failed_step: failed, outputs: out, trace, executed: trace.filter((t) => t.status === 'succeeded').length };
  }
  // Goal planning (deterministic, no LLM): to call `target`, every required input field must come from `provided` or from the output of a
  // verified (>= minLevel) capability that has a field with the same name (or an alias). Producers are chosen by key order; chains up to depth 3.
  async autoplan({ target, provided = {} }) { // async because it validates through plan(), which reads live levels
    const steps = []; const used = new Set(); let ctr = 0;
    const build = async (key, depth) => {
      if (depth > 3) return { error: `dependency chain deeper than 3 at ${key}` };
      const c = this.gw.describe(key); const input = {}; const need = c.input_schema.required || [];
      for (const f of need) {
        if (f in provided) { input[f] = provided[f]; continue; }
        const fSchema = c.input_schema.properties?.[f] || {};
        const names = [f, ...(ALIASES[f] || [])];
        // Producer eligibility comes from the core's level, not the gateway's copy: a claimed capability is not a producer.
        const producers = [];
        for (const p of Object.values(this.gw.reg.capabilities)) {
          if (p.key === key || used.has(p.key) || !p.output_schema?.properties) continue;
          if (LEVELS.indexOf(await this.gw.levelOf(p)) >= LEVELS.indexOf(this.minLevel)) producers.push(p);
        }
        // 1) name/alias match with a compatible declared shape (deterministic, no guessing)
        let cand = [];
        for (const p of producers) for (const n of names) if (n in p.output_schema.properties && fieldCompatible(fSchema, p.output_schema.properties[n])) cand.push({ prod: p, field: n, how: 'name' });
        // 2) constraint-unique match: exactly one (producer, field) pair whose declared shape always satisfies the consumer.
        // Only for fields that declare a distinguishing constraint; an unconstrained field would match anything = guessing.
        const distinguishing = fSchema.type && (fSchema.pattern || fSchema.minLength != null || fSchema.maxLength != null || fSchema.minimum != null || fSchema.maximum != null);
        if (!cand.length && distinguishing) {
          for (const p of producers) for (const [n, ps] of Object.entries(p.output_schema.properties)) if (fieldCompatible(fSchema, ps)) cand.push({ prod: p, field: n, how: 'shape' });
          if (cand.length > 1) return { error: `required field "${f}" for ${key} matches ${cand.length} producer fields by shape (${cand.map((x) => x.prod.key + '.' + x.field).join(', ')}); refusing to guess` };
        }
        cand.sort((a, b) => (a.prod.key < b.prod.key ? -1 : 1) || (a.field < b.field ? -1 : 1));
        const pick = cand[0];
        if (!pick) return { error: `no verified capability produces required field "${f}" for ${key} (name, alias or compatible shape)` };
        used.add(pick.prod.key);
        const sub = await build(pick.prod.key, depth + 1); if (sub.error) return sub;
        input[f] = { $ref: `${sub.id}.${pick.field}` };
      }
      const id = `n${++ctr}`; steps.push({ id, capability: key, input }); return { id };
    };
    try { this.gw.describe(target); } catch { return { ok: false, errors: [`unknown capability ${target}`] }; }
    const r = await build(target, 0); if (r.error) return { ok: false, errors: [r.error] };
    // renumber in execution order
    const map = {}; steps.forEach((st, i) => { map[st.id] = `s${i + 1}`; });
    const fix = (v) => (v && typeof v === 'object' ? (v.$ref ? { $ref: v.$ref.replace(/^[^.]+/, (m) => map[m] || m) } : Array.isArray(v) ? v.map(fix) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x)]))) : v);
    const out = steps.map((st) => ({ id: map[st.id], capability: st.capability, input: fix(st.input) }));
    const v = await this.plan(out); return v.ok ? { ok: true, steps: out } : { ok: false, errors: v.errors };
  }
}
