// Verify the public agent card the way a stranger would: with nothing but the public key.
//
// Two sources, one verifier: the card the core serves at /.well-known/agent-card.json, and the static file
// `nexus-core export-agent-card` writes for a domain served by a static host. The key comes from
// GET /v1/nexus/keys, which publishes the receipt key chain. An edited card, a card signed by another key, and
// a card with a swapped signature must all fail, or the check proves nothing.
//
// Usage: NEXUS_BASE=http://127.0.0.1:18080 KC_CARD_FILE=/tmp/card.json node sim/verify_agent_card.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import { canonical, sha256hex } from './nexus_client.mjs';

const BASE = (process.env.NEXUS_BASE || 'http://127.0.0.1:18080').replace(/\/$/, '');
const FILE = process.env.KC_CARD_FILE || '';
const results = [];
const check = (id, name, ok, detail = '') => {
  results.push({ id, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 500)}`);
};

async function chain() {
  const r = await fetch(`${BASE}/v1/nexus/keys`);
  if (!r.ok) throw new Error(`GET /v1/nexus/keys -> ${r.status}`);
  return r.json();
}

// Empty string means the card verifies; anything else names the first thing that did not hold.
function whyNot(card, jwk) {
  const sig = Array.isArray(card.signatures) ? card.signatures[0] : null;
  if (!sig) return 'no signatures[0]';
  if (sig.alg !== 'EdDSA') return `alg ${sig.alg}`;
  const { signatures, ...unsigned } = card;
  const canon = canonical(unsigned);
  if (sig.payload_sha256 !== sha256hex(canon)) return 'payload_sha256 does not rebuild';
  try {
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    if (!crypto.verify(null, Buffer.from(canon), key, Buffer.from(sig.signature, 'base64url'))) return 'signature does not verify';
  } catch (e) {
    return 'signature_error ' + String(e).slice(0, 80);
  }
  return '';
}

const keyFor = (kj, kid) => {
  const row = (kj.chain || []).find((c) => c.kid === kid);
  return row ? row.jwk : null;
};

async function main() {
  const kj = await chain();

  // 1) the card the core serves
  const r = await fetch(`${BASE}/.well-known/agent-card.json`);
  const served = await r.json().catch(() => ({}));
  const servedKid = served.signatures?.[0]?.kid || '';
  const servedJwk = keyFor(kj, servedKid);
  check('K-7.1', 'the well-known card is served without auth, names the published kid, and verifies against that key from the chain',
    r.status === 200 && servedKid !== '' && servedJwk !== null && whyNot(served, servedJwk) === '',
    `${r.status} kid=${servedKid} why=${servedJwk ? whyNot(served, servedJwk) : 'kid not in the chain'}`);

  check('K-7.2', 'the served card is an A2A card with the fields a reader needs, and it claims the sandbox, not a live endpoint',
    typeof served.name === 'string' && typeof served.version === 'string' &&
    Array.isArray(served.skills) && served.skills.length > 0 && Array.isArray(served.supportedInterfaces) && served.supportedInterfaces.length > 0 &&
    served.nexus?.mode === 'sandbox' && served.nexus?.currency === 'NXC_SANDBOX' && String(served.nexus?.real_payments).startsWith('blocked') &&
    served.nexus?.url_source === 'bind',
    JSON.stringify({ name: served.name, skills: served.skills?.length, nexus: served.nexus }).slice(0, 400));

  // 2) the same verification must fail on an edited card: a check that cannot fail proves nothing
  const edited = JSON.parse(JSON.stringify(served));
  edited.url = 'https://evil.example.test';
  const editedWhy = whyNot(edited, servedJwk);
  const renamed = JSON.parse(JSON.stringify(served));
  renamed.name = 'NEXUS production core';
  const renamedWhy = whyNot(renamed, servedJwk);
  const badSig = JSON.parse(JSON.stringify(served));
  if (badSig.signatures?.[0]) badSig.signatures[0].signature = 'AAAA';
  const badSigWhy = whyNot(badSig, servedJwk);
  const otherKey = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
  const wrongKeyWhy = whyNot(served, otherKey);
  check('K-7.3', 'an edited card, a renamed card, a swapped signature and a different public key are all rejected',
    editedWhy !== '' && renamedWhy !== '' && badSigWhy !== '' && wrongKeyWhy !== '',
    `edited=${editedWhy || 'ACCEPTED'} renamed=${renamedWhy || 'ACCEPTED'} badsig=${badSigWhy || 'ACCEPTED'} otherkey=${wrongKeyWhy || 'ACCEPTED'}`);

  // 3) the exported static file verifies the same way, and advertises the domain it will be published on
  if (FILE) {
    const fileCard = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const fileKid = fileCard.signatures?.[0]?.kid || '';
    const fileJwk = keyFor(kj, fileKid);
    check('K-7.4', 'the card export-agent-card wrote verifies against the same published chain',
      fileJwk !== null && whyNot(fileCard, fileJwk) === '', `kid=${fileKid} why=${fileJwk ? whyNot(fileCard, fileJwk) : 'kid not in the chain'}`);
    check('K-7.5', 'the exported card advertises the domain it is meant for and says the URL came from an explicit choice, and both cards are signed by the same key',
      fileKid === servedKid && fileCard.url === 'https://agent.operatorsignalai.com' && String(fileCard.nexus?.url_source).includes('--public-url'),
      `fileKid=${fileKid} servedKid=${servedKid} url=${fileCard.url} source=${fileCard.nexus?.url_source}`);
  }

  const pass = results.filter((x) => x.ok).length;
  console.log(`\nRESULT phase 8: ${pass}/${results.length} passed, ${results.length - pass} failed`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
});
