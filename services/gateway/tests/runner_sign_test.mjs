// Runner evidence signing tests: real key generation, real signing, real verification (node crypto, no mocks).
// Proves the gateway emits JWS wire form the core verifies: Ed25519 direct, ES256 = SHA-256 + IEEE-P1363 r||s.
import crypto from 'node:crypto';
import { canon } from '../rust_registry.mjs';
let n = 0, f = 0; const t = (name, ok, d = '') => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const envelope = { artifact_sha256: 'a'.repeat(64), capability_id: '00000000-0000-0000-0000-000000000001', details: {}, level: 'executed', pinned_commit_sha: 'b'.repeat(40), run_url: 'https://github.com/o/r/actions/runs/123' };
const msg = Buffer.from(canon(envelope));
t('canon: sorted compact bytes', msg.toString() === `{"artifact_sha256":"${'a'.repeat(64)}","capability_id":"00000000-0000-0000-0000-000000000001","details":{},"level":"executed","pinned_commit_sha":"${'b'.repeat(40)}","run_url":"https://github.com/o/r/actions/runs/123"}`);
// Ed25519 path
const ed = crypto.generateKeyPairSync('ed25519');
const sigEd = crypto.sign(null, msg, ed.privateKey);
t('Ed25519: real sign+verify roundtrip', crypto.verify(null, msg, ed.publicKey, sigEd) && sigEd.length === 64);
// ES256 path (the new one)
const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const sigEs = crypto.sign('sha256', msg, { key: ec.privateKey, dsaEncoding: 'ieee-p1363' });
// "not DER" must be proved by something that cannot be true by accident, and must not itself be a coin flip.
// Two earlier versions were coin flips and both turned CI red with a valid signature:
//   1. sigEs[0] !== 0x30 - a raw P1363 signature starts with 0x30 about once in 256 signatures (74 of 20,000
//      measured). It turned main red on fdd3b42.
//   2. sigDer.length >= 70 - wrong. OpenSSL encodes r and s as minimal two's-complement integers, so a component
//      whose top byte is zero is one byte shorter and the whole DER signature is 69 bytes. Measured over 20,000
//      fresh P-256 keys on 2026-12-09: 69 -> 36 (0.18%), 70 -> 4,976, 71 -> 9,952, 72 -> 5,036. This is what
//      failed nightly-random at iteration 105 of 200: the DER signature was 69 bytes, the signature was valid.
// P1363 for P-256 is exactly 64 bytes, and a DER encoding of a real P-256 signature is never 64 bytes (its
// minimum for non-degenerate r,s is 68). 64 is therefore the deterministic discriminator.
const sigDer = crypto.sign('sha256', msg, { key: ec.privateKey, dsaEncoding: 'der' });
t('ES256: real sign+verify roundtrip, raw P1363 64-byte signature (not DER)',
  crypto.verify('sha256', msg, { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, sigEs)
  && sigEs.length === 64
  && sigDer[0] === 0x30 && sigDer.length !== 64
  && crypto.verify('sha256', msg, { key: ec.publicKey, dsaEncoding: 'der' }, sigDer));
// The discriminator above only holds if a DER signature never happens to be 64 bytes. That is a measured claim,
// so it is measured here rather than assumed: 400 fresh keys, every DER length recorded and checked.
t('ES256: DER encodings never reach 64 bytes (the 64-byte discriminator is sound)', (() => {
  const lens = new Set();
  for (let i = 0; i < 400; i++) {
    const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const d = crypto.sign('sha256', msg, { key: k.privateKey, dsaEncoding: 'der' });
    lens.add(d.length);
    if (d.length === 64 || d[0] !== 0x30) return false;
  }
  return true;
})());
const pub = ec.publicKey.export({ format: 'jwk' });
t('public JWK: kty EC, crv P-256, x+y 32 bytes each, no private material', pub.kty === 'EC' && pub.crv === 'P-256' && !('d' in pub) && Buffer.from(pub.x, 'base64url').length === 32 && Buffer.from(pub.y, 'base64url').length === 32);
// Cross-impl anchor: the fixed vector the Rust core test verifies (same message/keys would regenerate it)
t('cross-impl vector still verifies in node (guard against drift)', (() => {
  const vk = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: '-rJQrngutsRgirpDKpBgGZul3pem28Cp2Khd5lRZnNw', y: '2ONrrUTkdrXCsisyJ9mei_UzighDY7HMjl3VpDdb5QU' }, format: 'jwk' });
  const sig = Buffer.from('3OI9j1tOBu7nXxFXcYkDNwXz0wh9JBCfkDdem7JnToBxyIOEyt4sSfI7qjip5UOrwojedtES_IJlbrpPU934Ew', 'base64url');
  return crypto.verify('sha256', Buffer.from('nexus es256 cross-impl vector v1'), { key: vk, dsaEncoding: 'ieee-p1363' }, sig);
})());
// Rotation: both algorithms' signatures verify against their own keys only
t('rotation window: each algorithm verifies only its own signature', !crypto.verify(null, msg, ed.publicKey, sigEs) && (() => { try { return !crypto.verify('sha256', msg, { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, sigEd); } catch { return true; } })());
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
