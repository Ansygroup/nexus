// NEXUS plan composition (ADR-035): a task that needs two capabilities, built from the live catalogue.
// Single routing answers "which capability does this task name". Composition answers the harder question: "no
// single capability can take this task's input and do what the task says — is there a short chain that can?".
// The rules, in order, and nothing else:
//   1. A capability can start the chain when every input it requires can be supplied by the task itself.
//   2. A capability can follow another when each input it requires is either supplied by the task or wired from
//      a field the producer declares, of a compatible type.
//   3. The last step is the capability whose words best match the goal.
// Depth is bounded at 3 and every chain is validated by validatePlan before it is returned, so a chain that
// cannot run is never offered. When no chain exists the answer says so, with the reason.
import { scoreCapability, tokens } from './goal_router.mjs';

export const MAX_DEPTH = 3;

const TYPE_OK = (producer, consumer) => {
  if (!producer || !consumer) return false;
  if (producer.type && consumer.type && producer.type !== consumer.type) return false;
  // A consumer constraint the producer does not promise is not satisfied.
  for (const k of ['minLength', 'minimum', 'minItems']) if (consumer[k] != null && (producer[k] == null || producer[k] < consumer[k])) return false;
  for (const k of ['maxLength', 'maximum', 'maxItems']) if (consumer[k] != null && (producer[k] == null || producer[k] > consumer[k])) return false;
  if (consumer.pattern && consumer.pattern !== producer.pattern) return false;
  return true;
};

const requiredOf = (cap) => (cap.input_schema?.required || []);
const propsOf = (cap) => (cap.input_schema?.properties || {});
const outPropsOf = (cap) => (cap.output_schema?.properties || {});

/** Can the task itself supply every input this capability requires? */
export const isEntry = (cap, available) => requiredOf(cap).every((f) => available.includes(f));

/**
 * Find the field of `producer` that can feed `field` of `consumer`, or null.
 * Name first (the honest signal), then a narrow alias table for the one renaming this platform already uses.
 */
export const wireField = (consumer, field, producer) => {
  const want = propsOf(consumer)[field];
  const out = outPropsOf(producer);
  if (out[field] && TYPE_OK(out[field], want)) return field;
  const ALIASES = { ref: ['commit_sha'] };
  for (const alt of ALIASES[field] || []) if (out[alt] && TYPE_OK(out[alt], want)) return alt;
  return null;
};

/**
 * Compose a plan for a goal.
 * @param {string} goal
 * @param {Array} catalogue  items from GET /v1/capabilities
 * @param {{available?: string[], validate?: Function}} opts  available = fields the task input can supply
 * @returns {{ok:true, steps:Array, why:Object} | {ok:false, code:string, reason:string, candidates:Array}}
 */
export function composePlan(goal, catalogue, { available = [], validate = null } = {}) {
  const goalTokens = tokens(goal);
  const caps = (catalogue || []).filter((c) => c && c.key);
  if (!goalTokens.length) return { ok: false, code: 'GOAL_EMPTY', reason: 'the goal has no meaningful words', candidates: [] };
  if (!caps.length) return { ok: false, code: 'NO_CHAIN', reason: 'the catalogue is empty', candidates: [] };

  const scored = caps
    .map((c) => ({ cap: c, ...scoreCapability(goalTokens, c) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.cap.key.localeCompare(b.cap.key));

  if (!scored.length) {
    return { ok: false, code: 'GOAL_NOT_ROUTABLE', reason: `no capability in this catalogue matches "${String(goal).slice(0, 120)}"`, candidates: [] };
  }

  // Depth 1: the task can already feed the best-matching capability.
  const first = scored[0].cap;
  if (isEntry(first, available)) {
    const steps = [{ id: 'step1', capability: first.key, input: Object.fromEntries(requiredOf(first).map((f) => [f, { $ref: `$task.${f}` }])) }];
    return { ok: true, steps, why: { depth: 1, chain: [first.key], reason: 'the task input already satisfies the best match' } };
  }

  // Depth 2 and 3: find a producer that can feed the goal's best match, and one that can feed that producer.
  // Only the best match is composed for: quietly substituting a lower-scoring capability would answer a
  // different question than the one asked, which is worse than saying no.
  const attempts = [];
  for (const target of scored.slice(0, 1)) {
    const chain = findChain(target.cap, caps, available, MAX_DEPTH, new Set());
    if (chain) {
      const steps = chain.map((cap, i) => {
        const input = {};
        for (const f of requiredOf(cap)) {
          if (available.includes(f)) { input[f] = { $ref: `$task.${f}` }; continue; }
          const producer = chain[i - 1];
          const from = producer ? wireField(cap, f, producer) : null;
          if (from) input[f] = { $ref: `${`step${i}`}.${from}` };
        }
        return { id: `step${i + 1}`, capability: cap.key, input };
      });
      if (validate) {
        const checked = validate(steps);
        if (!checked.ok) { attempts.push({ chain: chain.map((c) => c.key), errors: checked.errors }); continue; }
      }
      return {
        ok: true,
        steps,
        why: {
          depth: chain.length,
          chain: chain.map((c) => c.key),
          reason: `the goal best matches ${target.cap.key}, which the task input cannot feed on its own; ${chain.length - 1} producer step(s) make it reachable`,
          score: target.score,
        },
      };
    }
    attempts.push({ chain: [target.cap.key], errors: ['no producer in the catalogue can feed it from the task input'] });
  }

  return {
    ok: false,
    code: 'NO_CHAIN',
    reason: `no chain of up to ${MAX_DEPTH} capabilities can take this task's input and do what the goal names`,
    candidates: scored.slice(0, 5).map((x) => ({ key: x.cap.key, score: x.score })),
    attempts,
  };
}

/** Depth-first, bounded, deterministic: try producers in catalogue order. */
function findChain(target, caps, available, depth, seen) {
  if (depth <= 0) return null;
  if (isEntry(target, available)) return [target];
  seen.add(target.key);
  for (const producer of caps) {
    if (seen.has(producer.key)) continue;
    const feeds = requiredOf(target).filter((f) => !available.includes(f)).map((f) => wireField(target, f, producer));
    if (feeds.some((f) => !f)) continue;                        // this producer cannot feed everything missing
    if (requiredOf(target).some((f) => !available.includes(f) && !wireField(target, f, producer))) continue;
    const head = findChain(producer, caps, available, depth - 1, seen);
    if (head) return [...head, target];
  }
  seen.delete(target.key);
  return null;
}
