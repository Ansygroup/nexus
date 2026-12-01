// Offline SDK tests: wire-format vectors shared with the Rust core and the sim client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, canonical, contentDigest, sigBase, termsHash, contractTerms, money, SITE_ANALYSIS, NexusError } from '../src/index.js';

test('canonical JSON: sorted keys, compact, undefined dropped', () => {
  assert.equal(canonical({ b: 1, a: 'x', c: undefined, d: [true, null] }), '{"a":"x","b":1,"d":[true,null]}');
});

test('canonical JSON: floats are rejected (cannot be signed safely)', () => {
  assert.throws(() => canonical({ x: 1.5 }), /floats/);
});

test('content-digest wire format', () => {
  const cd = contentDigest('{"hello":"nexus"}');
  assert.match(cd, /^sha-256=:[A-Za-z0-9+/=]+:$/);
});

test('Ed25519 request signature matches the Rust core vector (auth::tests::signature_vector)', () => {
  const k = new Keypair(Buffer.alloc(32, 1));
  const body = '{"hello":"nexus"}';
  const params = '("@method" "@target-uri" "content-digest");created=1700000000;nonce="vector-nonce-0001";keyid="00000000-0000-0000-0000-000000000001:k1";alg="ed25519"';
  const sig = k.signB64url(sigBase('POST', 'http://127.0.0.1:8080/v1/tasks', contentDigest(body), params));
  assert.equal(sig, 'Lop3r65tzM6LU6_4CtYchOTbF1iezNPaNXCMbhnCG5jPviv-94yg160w028F6J4DmD9M8VBBeK0lC4gG-DleBA');
});

test('signature verifies against the public JWK', () => {
  const k = new Keypair();
  const data = 'payload to sign';
  assert.ok(Keypair.verify(k.publicJwk(), data, k.signB64url(data)));
  assert.ok(!Keypair.verify(k.publicJwk(), data + 'x', k.signB64url(data)));
});

test('contract terms hash is stable and binds task, quote, verifier and criteria', () => {
  const task = { id: 't1', request: { capability: SITE_ANALYSIS.capability, acceptance_criteria: SITE_ANALYSIS.criteria } };
  const quote = { id: 'q1', provider_agent_id: 'p1', price: money(3_000_000) };
  const h1 = termsHash(task, quote, 'v1');
  assert.equal(h1, termsHash(task, quote, 'v1'));
  assert.notEqual(h1, termsHash(task, quote, 'v2'));
  assert.notEqual(h1, termsHash(task, { ...quote, price: money(3_000_001) }, 'v1'));
  assert.match(h1, /^[0-9a-f]{64}$/);
});

test('money() builds the sandbox currency shape', () => {
  assert.deepEqual(money(5_000_000), { currency: 'NXC_SANDBOX', amount_micro: 5_000_000 });
});

test('NexusError carries status and problem code', () => {
  const e = new NexusError({ status: 409, json: { code: 'IDEMPOTENCY_CONFLICT', title: 'conflict', detail: 'key reused' }, text: '{}' });
  assert.equal(e.status, 409);
  assert.equal(e.code, 'IDEMPOTENCY_CONFLICT');
  assert.match(e.message, /key reused/);
});
