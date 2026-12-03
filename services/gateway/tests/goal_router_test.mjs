// Unit tests for the goal router (ADR-033). Pure function, no core, no network: these pin the routing
// rules themselves, including the cases that must refuse rather than guess.
import test from 'node:test';
import assert from 'node:assert/strict';
import { routeGoal, tokens, scoreCapability } from '../goal_router.mjs';

const cap = (key, description, extra = {}) => ({ id: `id-${key}`, key, description, runnable: true, evidence_level: 'executed', ...extra });

const catalogue = [
  cap('text.word_count', 'Counts words and characters in a text.'),
  cap('text.sha256', 'Returns the SHA-256 hex digest of a text.'),
  cap('text.uppercase_eu', 'Uppercases a text; must run in the EU region.'),
  cap('video.thumbnail', 'Extracts a thumbnail from a video (GPU).', { runnable: false, evidence_level: 'tested' }),
];

test('tokens drop stopwords, split keys, and singularize', () => {
  assert.deepEqual(tokens('Count the words in this text'), ['count', 'word', 'text']);
  assert.deepEqual(tokens('text.word_count'), ['text', 'word', 'count']);
});

test('a goal routes to the capability its words name', () => {
  const r = routeGoal('count the words in this text', catalogue);
  assert.equal(r.ok, true);
  assert.equal(r.chosen.key, 'text.word_count');
  assert.ok(r.chosen.score > 0.9);
  assert.deepEqual(r.chosen.matched_terms.sort(), ['count', 'text', 'word']);
});

test('a different goal routes to a different capability', () => {
  assert.equal(routeGoal('sha256 digest of the text', catalogue).chosen.key, 'text.sha256');
  assert.equal(routeGoal('uppercase the text in the eu region', catalogue).chosen.key, 'text.uppercase_eu');
});

test('key words weigh more than description words', () => {
  const goalTokens = tokens('sha256');
  const byKey = scoreCapability(goalTokens, catalogue[1]);
  const byDesc = scoreCapability(goalTokens, { key: 'zzz', description: 'sha256' });
  assert.ok(byKey.score > byDesc.score);
});

test('an unrelated goal is a miss, not a guess', () => {
  const r = routeGoal('book me a flight to cairo', catalogue);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'GOAL_NOT_ROUTABLE');
});

test('an empty goal is refused', () => {
  const r = routeGoal('the of and', catalogue);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'GOAL_EMPTY');
});

test('an exact tie is answered as a tie', () => {
  const r = routeGoal('text', catalogue);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'GOAL_AMBIGUOUS');
  assert.ok(r.candidates.length >= 2);
  assert.ok(r.candidates.every((c) => c.score === r.candidates[0].score));
});

test('a capability below executed evidence is chosen but flagged, not refused', () => {
  const r = routeGoal('extract a thumbnail from a video', catalogue);
  assert.equal(r.ok, true);
  assert.equal(r.chosen.key, 'video.thumbnail');
  assert.equal(r.chosen.runnable, false);
  assert.match(r.warning, /tested/);
});

test('a runnable choice carries no warning', () => {
  assert.equal(routeGoal('count the words in this text', catalogue).warning, null);
});

test('the returned candidates carry the evidence the choice was made on', () => {
  const r = routeGoal('count the words in this text', catalogue);
  assert.ok(r.candidates.length >= 2);
  for (const c of r.candidates) {
    assert.equal(typeof c.score, 'number');
    assert.ok(Array.isArray(c.matched_terms));
    assert.equal(typeof c.runnable, 'boolean');
  }
});
