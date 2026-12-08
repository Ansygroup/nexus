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
// "not DER" is proved by the DER form itself, not by the raw signature's first byte: a raw P1363 signature is
// r||s with a uniformly random first byte, so it starts with 0x30 about once in 256 signatures (74 of 20,000
// measured). Asserting sigEs[0] !== 0x30 made this test fail roughly 1 run in 256 for no reason - it turned main
// red on fdd3b42 with a valid signature. A DER ECDSA signature is always 0x30 <len> ... and 70-72 bytes long.
const sigDer = crypto.sign('sha256', msg, { key: ec.privateKey, dsaEncoding: 'der' });
t('ES256: real sign+verify roundtrip, raw P1363 64-byte signature (not DER)',
  crypto.verify('sha256', msg, { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, sigEs)
  && sigEs.length === 64
  && sigDer[0] === 0x30 && sigDer.length >= 70 && sigDer.length <= 72);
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
