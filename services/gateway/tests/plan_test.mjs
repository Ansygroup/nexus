// Unit tests for plan validation and execution (ADR-035). Pure: the catalogue and the step runner are passed
// in, so every refusal and every ordering rule is exercised without a core.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePlan, executePlan } from '../plan.mjs';

const cap = (key, { level = 'tested', input = {}, output = {} } = {}) => ({
  id: `id-${key}`, key, evidence_level: level,
  input_schema: { type: 'object', required: Object.keys(input), properties: input },
  output_schema: { type: 'object', properties: output },
});

const text = { type: 'string', minLength: 1 };
const catalogue = [
  cap('chain.upper', { input: { text }, output: { text: { type: 'string' } } }),
  cap('chain.count', { input: { text }, output: { words: { type: 'integer' }, chars: { type: 'integer' } } }),
  cap('chain.weak', { level: 'claimed', input: { text }, output: { text: { type: 'string' } } }),
];

const twoStep = [
  { id: 'up', capability: 'chain.upper', input: { text: { $ref: '$task.text' } } },
  { id: 'count', capability: 'chain.count', input: { text: { $ref: 'up.text' } } },
];

test('a valid two-step plan validates and layers in dependency order', () => {
  const r = validatePlan(twoStep, { catalogue });
  assert.equal(r.ok, true);
  assert.deepEqual(r.layers, [['up'], ['count']]);
  assert.deepEqual(r.deps, { up: [], count: ['up'] });
});

test('an unknown capability is refused before anything runs', () => {
  const r = validatePlan([{ id: 'x', capability: 'nope.nope', input: {} }], { catalogue });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /unknown capability/);
});

test('a cycle is refused', () => {
  const r = validatePlan([
    { id: 'a', capability: 'chain.upper', input: { text: { $ref: 'b.text' } } },
    { id: 'b', capability: 'chain.upper', input: { text: { $ref: 'a.text' } } },
  ], { catalogue });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /cycle/);
});

test('a reference to an unknown step, and a self reference, are both refused', () => {
  const unknown = validatePlan([
    { id: 'a', capability: 'chain.count', input: { text: { $ref: 'ghost.text' } } },
  ], { catalogue });
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors.join(' '), /unknown step/);
  const self = validatePlan([
    { id: 'a', capability: 'chain.upper', input: { text: { $ref: 'a.text' } } },
  ], { catalogue });
  assert.equal(self.ok, false);
  assert.match(self.errors.join(' '), /itself/);
});

test('a reference to a field the producer does not declare is refused', () => {
  const r = validatePlan([
    { id: 'up', capability: 'chain.upper', input: { text: { $ref: '$task.text' } } },
    { id: 'count', capability: 'chain.count', input: { text: { $ref: 'up.not_a_field' } } },
  ], { catalogue });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /does not declare/);
});

test('a literal input that violates the schema is refused, and refs are not judged early', () => {
  const bad = validatePlan([{ id: 'a', capability: 'chain.count', input: { text: 42 } }], { catalogue });
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(' '), /expected string/);
  const refd = validatePlan([{ id: 'a', capability: 'chain.count', input: { text: { $ref: '$task.text' } } }], { catalogue });
  assert.equal(refd.ok, true, 'a ref is checked when its value arrives, not before');
});

test('a capability below the trust floor is a warning on the plan, not a refusal', () => {
  const r = validatePlan([{ id: 'w', capability: 'chain.weak', input: { text: { $ref: '$task.text' } } }], { catalogue });
  assert.equal(r.ok, true, 'the core decides what it will run; the surface reports the evidence level');
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /evidence level "claimed"/);
});

test('every problem is reported at once, not the first one', () => {
  const r = validatePlan([
    { id: 'a', capability: 'nope', input: {} },
    { id: 'b', capability: 'chain.upper', input: { text: { $ref: 'ghost.text' } } },
    { id: 'c', capability: 'chain.count', input: { text: 42 } },
  ], { catalogue });
  assert.equal(r.ok, false);
  assert.ok(r.errors.length >= 3, `expected several errors, got: ${r.errors.join(' | ')}`);
});

test('broken step ids stop validation, because the graph is undefined without them', () => {
  const r = validatePlan([
    { id: 'a', capability: 'chain.count', input: {} },
    { id: 'a', capability: 'chain.count', input: {} },
  ], { catalogue });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors, ['duplicate step id "a"']);
});

test('execution wires the first step output into the second, and returns the last result', async () => {
  const seen = [];
  const run = async (step, input) => {
    seen.push([step.id, input]);
    if (step.id === 'up') return { status: 'succeeded', result: { text: String(input.text).toUpperCase() }, execution_id: 'ex-1', runtime: 'mock' };
    return { status: 'succeeded', result: { words: String(input.text).split(' ').length, chars: input.text.length }, execution_id: 'ex-2', runtime: 'mock' };
  };
  const v = validatePlan(twoStep, { catalogue });
  const out = await executePlan({ ...v, taskInput: { text: 'hello world' } }, run);
  assert.equal(out.status, 'succeeded');
  assert.deepEqual(seen[0], ['up', { text: 'hello world' }]);
  assert.deepEqual(seen[1], ['count', { text: 'HELLO WORLD' }]);
  assert.equal(out.result.words, 2);
  assert.equal(out.steps.length, 2);
  assert.equal(out.steps[1].execution_id, 'ex-2');
});

test('a failing producer aborts its dependent instead of running it on nothing', async () => {
  const calls = [];
  const run = async (step) => {
    calls.push(step.id);
    return { status: 'failed', error: { code: 'RUNTIME_UNAVAILABLE', message: 'no runtime' }, result: null };
  };
  const v = validatePlan(twoStep, { catalogue });
  const out = await executePlan({ ...v, taskInput: { text: 'x' } }, run);
  assert.equal(out.status, 'failed');
  assert.equal(out.failed_step, 'up');
  assert.deepEqual(calls, ['up'], 'the dependent must not be called');
  assert.equal(out.steps[1].status, 'skipped');
  assert.equal(out.steps[1].error.code, 'DEPENDENCY_FAILED');
});

test('independent steps in one layer run without depending on each other', async () => {
  const order = [];
  const plan = [
    { id: 'a', capability: 'chain.count', input: { text: { $ref: '$task.text' } } },
    { id: 'b', capability: 'chain.count', input: { text: { $ref: '$task.text' } } },
  ];
  const v = validatePlan(plan, { catalogue });
  assert.deepEqual(v.layers, [['a', 'b']]);
  const out = await executePlan({ ...v, taskInput: { text: 'one two' } }, async (step) => {
    order.push(step.id);
    return { status: 'succeeded', result: { words: 2, chars: 7 } };
  });
  assert.equal(out.status, 'succeeded');
  assert.deepEqual(order.sort(), ['a', 'b']);
});

test('an unresolvable ref fails that step with its own code', async () => {
  const v = validatePlan([
    { id: 'up', capability: 'chain.upper', input: { text: { $ref: '$task.text' } } },
    { id: 'count', capability: 'chain.count', input: { text: { $ref: 'up.text' } } },
  ], { catalogue });
  const out = await executePlan({ ...v, taskInput: { text: 'x' } }, async (step) =>
    (step.id === 'up' ? { status: 'succeeded', result: {} } : { status: 'succeeded', result: { words: 1, chars: 1 } }));
  assert.equal(out.status, 'failed');
  assert.equal(out.steps[1].error.code, 'REF_UNRESOLVED');
});

test('a plan over the step limit is refused', () => {
  const many = Array.from({ length: 11 }, (_, i) => ({ id: `s${i}`, capability: 'chain.count', input: { text: 'x' } }));
  const r = validatePlan(many, { catalogue });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /limit is 10/);
});
