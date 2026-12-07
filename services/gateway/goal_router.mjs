// NEXUS goal router (ADR-033): a task in, the right capability picked out of the live catalogue.
// The first version of the job surface made the caller name a capability key. A person with a task does
// not know capability keys, so the surface routes a goal to a capability here.
// What this is: deterministic keyword routing over the catalogue the caller can already see. It reads each
// capability's key parts (split on '.' and '_') and its description, and scores how much of the goal those
// cover. No model, no network, no hidden state: the same goal and the same catalogue always give the same
// answer, and every candidate's score and matched terms are returned so the choice can be checked.
// What this is not: it does not understand intent beyond shared words, it does not read input schemas to
// build input, and it will not guess between two equally good candidates. A tie is answered as a tie.
// It does not decide what may run: a capability's evidence level is reported on the choice, and the core
// still owns the decision to execute.
const STOPWORDS = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those', 'of', 'for', 'to', 'in', 'on', 'at', 'by', 'with',
  'me', 'my', 'i', 'you', 'your', 'it', 'its', 'is', 'are', 'be', 'do', 'does', 'can', 'could', 'would',
  'please', 'and', 'or', 'then', 'some', 'any', 'into', 'from', 'out', 'up', 'as', 'so',
]);

const singular = (t) => (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t);

export const tokens = (text) => String(text || '')
  .toLowerCase()
  .split(/[^a-z0-9]+/)
  .filter(Boolean)
  // Stopwords are checked before singularizing: "this" must not become "thi" and slip back in.
  .filter((t) => !STOPWORDS.has(t))
  .map(singular)
  .filter(Boolean);

// Key weight is the point: a word in the capability's own name says more than a word in its prose.
const KEY_WEIGHT = 3;
const DESC_WEIGHT = 1;

export function scoreCapability(goalTokens, cap) {
  const keyTokens = new Set(tokens(cap.key));
  const descTokens = new Set(tokens(cap.description));
  const keyHits = [];
  const descHits = [];
  for (const t of goalTokens) {
    if (keyTokens.has(t)) keyHits.push(t);
    else if (descTokens.has(t)) descHits.push(t);
  }
  const raw = KEY_WEIGHT * keyHits.length + DESC_WEIGHT * descHits.length;
  const score = goalTokens.length ? Math.min(1, raw / (KEY_WEIGHT * goalTokens.length)) : 0;
  return { score, matched_terms: [...keyHits, ...descHits], key_hits: keyHits.length, desc_hits: descHits.length };
}

const asCandidate = (cap, scored) => ({
  key: cap.key,
  id: cap.id ?? null,
  score: Number(scored.score.toFixed(4)),
  matched_terms: scored.matched_terms,
  runnable: cap.runnable === true,
  // A separate flag: `runnable` stays "executed evidence". This one only says the handler ran on this machine.
  locally_proved: cap.locally_proved === true,
  evidence_level: cap.evidence_level ?? cap.trust_level ?? null,
});

/**
 * Route a goal to one capability.
 * @param {string} goal
 * @param {Array<object>} capabilities  items from GET /v1/capabilities
 * @returns {{ok:true, chosen:object, candidates:object[]} | {ok:false, code:string, message:string, candidates:object[]}}
 */
export function routeGoal(goal, capabilities) {
  const goalTokens = tokens(goal);
  const all = (Array.isArray(capabilities) ? capabilities : [])
    .map((cap) => asCandidate(cap, scoreCapability(goalTokens, cap)))
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));

  const named = all.slice(0, 5);
  if (!goalTokens.length) {
    return { ok: false, code: 'GOAL_EMPTY', message: '`goal` must contain at least one meaningful word', candidates: named };
  }
  const top = all[0];
  if (!top || top.score <= 0) {
    return {
      ok: false,
      code: 'GOAL_NOT_ROUTABLE',
      message: `no capability in this catalogue matches "${String(goal).slice(0, 120)}"`,
      candidates: all.slice(0, 20),
    };
  }
  const second = all[1];
  // An exact tie is a real question, not a coin toss: answer it as one.
  if (second && Math.abs(second.score - top.score) < 1e-9 && second.score > 0) {
    return {
      ok: false,
      code: 'GOAL_AMBIGUOUS',
      message: `"${String(goal).slice(0, 120)}" matches ${top.key} and ${second.key} equally; name the capability`,
      candidates: all.filter((c) => Math.abs(c.score - top.score) < 1e-9),
    };
  }
  // Evidence level is reported, not used to block: the catalogue's `runnable` flag says whether a capability
  // has executed evidence, and the core — not the router — decides what it will run. A claimed capability that
  // runs on the mock runtime must not be presented as evidence-backed, so the choice carries the warning.
  const warning = top.runnable
    ? null
    : top.locally_proved
      ? `${top.key} is at evidence level "locally_proved": proved on this machine, not by CI. Its result is not evidence-backed.`
      : `${top.key} is at evidence level "${top.evidence_level}", not "executed": its result is not evidence-backed`;
  return { ok: true, chosen: top, candidates: named, warning };
}
