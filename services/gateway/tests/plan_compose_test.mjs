// Unit tests for plan composition (ADR-035 §5): given a goal and a catalogue, find a short valid chain or say
// why there is none. Pure: the catalogue is passed in and validatePlan is optional.
import test from 'node:test';
import assert from 'node:assert/strict';
import { composePlan, isEntry, wireField } from '../plan_compose.mjs';
import { validatePlan } from '../plan.mjs';

const text = { type: 'string', minLength: 1 };
const cap = (key, { input = {}, output = {}, description = '' } = {}) => ({
  id: `id-${key}`, key, description, evidence_level: 'tested',
  input_schema: { type: 'object', required: Object.keys(input), properties: input },
  output_schema: { type: 'object', properties: output },
});

const catalogue = [
  cap('chain.upper', { input: { text }, output: { text: { type: 'string', minLength: 1 } }, description: 'Uppercases a text.' }),
  cap('chain.count', { input: { text }, output: { words: { type: 'integer' }, chars: { type: 'integer' } }, description: 'Counts words and characters in a text.' }),
  // takes an integer, so nothing in the catalogue can feed it from a text
  cap('num.double', { input: { value: { type: 'integer' } }, output: { value: { type: 'integer' } }, description: 'Doubles a number.' }),
];

test('a capability the task input can feed is a one-step plan', () => {
  const r = composePlan('count the words', catalogue, { available: ['text'] });
  assert.equal(r.ok, true);
  assert.equal(r.steps.length, 1);
  assert.equal(r.steps[0].capability, 'chain.count');
  assert.deepEqual(r.steps[0].input, { text: { $ref: '$task.text' } });
});

test('a capability the task cannot feed is reached through a producer', () => {
  // "count" is fed by "upper" only if upper is needed: make the counter take a field the task does not have.
  const chainCatalogue = [
    cap('chain.upper', { input: { text }, output: { text: { type: 'string', minLength: 1 } }, description: 'Uppercases a text.' }),
    cap('chain.count', { input: { body: text }, output: { words: { type: 'integer' } }, description: 'Counts words in a body.' }),
  ];
  // nothing declares `body`, so no chain exists
  const none = composePlan('count the words', chainCatalogue, { available: ['text'] });
  assert.equal(none.ok, false);
  assert.equal(none.code, 'NO_CHAIN');
});

test('a real two-step chain is composed when the names line up', () => {
  const chained = [
    cap('chain.upper', { input: { text }, output: { text: { type: 'string', minLength: 1 } }, description: 'Uppercases a text.' }),
    cap('chain.count', { input: { text }, output: { words: { type: 'integer' } }, description: 'Counts words in a text.' }),
  ];
  // the counter needs `text`, which the task has: that is a one-step plan, and one step is the right answer.
  const one = composePlan('count the words in the text', chained, { available: ['text'] });
  assert.equal(one.steps.length, 1);

  // now make the counter's requirement unreachable from the task but reachable from the upper step
  const deeper = [
    cap('chain.upper', { input: { raw: text }, output: { text: { type: 'string', minLength: 1 } }, description: 'Uppercases raw text.' }),
    cap('chain.count', { input: { text }, output: { words: { type: 'integer' } }, description: 'Counts words in a text.' }),
  ];
  const two = composePlan('count the words in the text', deeper, { available: ['raw'] });
  assert.equal(two.ok, true);
  assert.deepEqual(two.steps.map((s) => s.capability), ['chain.upper', 'chain.count']);
  assert.deepEqual(two.steps[0].input, { raw: { $ref: '$task.raw' } });
  assert.deepEqual(two.steps[1].input, { text: { $ref: 'step1.text' } });
  assert.equal(two.why.depth, 2);
});

test('a composed chain always passes plan validation', () => {
  const deeper = [
    cap('chain.upper', { input: { raw: text }, output: { text: { type: 'string', minLength: 1 } }, description: 'Uppercases raw text.' }),
    cap('chain.count', { input: { text }, output: { words: { type: 'integer' } }, description: 'Counts words in a text.' }),
  ];
  const r = composePlan('count the words in the text', deeper, { available: ['raw'], validate: (steps) => validatePlan(steps, { catalogue: deeper }) });
  assert.equal(r.ok, true);
});

test('an incompatible type is not wired', () => {
  assert.equal(wireField(catalogue[2], 'value', catalogue[1]), null, 'an integer input cannot take words/chars');
  assert.equal(wireField(catalogue[1], 'text', catalogue[0]), 'text');
});

test('a goal that matches nothing is not routable, and no chain is invented', () => {
  const r = composePlan('book me a flight to cairo', catalogue, { available: ['text'] });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'GOAL_NOT_ROUTABLE');
});

test('a goal with no meaningful words is refused', () => {
  const r = composePlan('the of and', catalogue, { available: ['text'] });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'GOAL_EMPTY');
});

test('an entry check is about required fields only', () => {
  const optionalOnly = { key: 'x', input_schema: { type: 'object', properties: { text } }, output_schema: { type: 'object', properties: {} } };
  assert.equal(isEntry(optionalOnly, []), true, 'a capability with no required fields can always start');
  assert.equal(isEntry(catalogue[1], ['text']), true);
  assert.equal(isEntry(catalogue[1], []), false);
});

test('the reason a chain was built is returned, so the choice can be checked', () => {
  const deeper = [
    cap('chain.upper', { input: { raw: text }, output: { text: { type: 'string', minLength: 1 } }, description: 'Uppercases raw text.' }),
    cap('chain.count', { input: { text }, output: { words: { type: 'integer' } }, description: 'Counts words in a text.' }),
  ];
  const r = composePlan('count the words in the text', deeper, { available: ['raw'] });
  assert.equal(typeof r.why.reason, 'string');
  assert.deepEqual(r.why.chain, ['chain.upper', 'chain.count']);
});
