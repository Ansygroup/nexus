import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchRequest, scheduledHandler } from '../src/index.js';

test('the dispatch goes to the guard, not to scout.yml', () => {
  const req = dispatchRequest('tok');
  assert.equal(req.method, 'POST');
  assert.equal(new URL(req.url).pathname, '/repos/Ansygroup/nexus/actions/workflows/scout-guard.yml/dispatches');
});

test('it sends the token, a user agent and ref main', async () => {
  const req = dispatchRequest('tok');
  assert.equal(req.headers.get('authorization'), 'Bearer tok');
  assert.equal(req.headers.get('user-agent'), 'nexus-scout-timer');
  assert.deepEqual(await req.json(), { ref: 'main' });
});

test('no token refuses before any request is made', () => {
  assert.throws(() => dispatchRequest(''), /no token/);
});

test('204 is success', async () => {
  const fake = async () => new Response(null, { status: 204 });
  assert.equal(await scheduledHandler({ GH_TOKEN: 'tok' }, fake), 204);
});

test('a 401 throws instead of passing silently', async () => {
  const fake = async () => new Response('{"message":"Bad credentials"}', { status: 401 });
  await assert.rejects(() => scheduledHandler({ GH_TOKEN: 'bad' }, fake), /dispatch failed: 401/);
});
