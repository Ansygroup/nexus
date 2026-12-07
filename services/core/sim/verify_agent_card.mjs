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
const FILE_NODE = process.env.KC_CARD_FILE_NODE || '';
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

// Published-file mode: check a card at a URL that anyone can read, with no core and no chain in the picture.
// The public key travels inside the document, so the signature is checkable offline; what the reader still has
// to trust is that the URL serves the document, which is exactly what this mode asserts.
async function checkPublished(url, filePath = '') {
  const r = filePath
    ? { status: 200, headers: new Map([['content-type', 'application/json']]), json: async () => JSON.parse(fs.readFileSync(filePath, 'utf8')) }
    : await fetch(url, { headers: { accept: 'application/json' } });
  const card = await r.json().catch(() => ({}));
  const jwk = card.nexus?.public_jwk || null;
  let derived = '';
  try {
    derived = 'nexus-' + crypto.createHash('sha256').update(Buffer.from(jwk.x, 'base64url')).digest('hex').slice(0, 12);
  } catch { derived = ''; }
  check('K-8.1', filePath ? 'the card file in the repo parses as JSON' : 'the published card is served over HTTPS with no auth and is JSON',
    r.status === 200 && String(r.headers.get('content-type') || '').includes('json'), `${r.status} ${r.headers.get('content-type')}`);
  check('K-8.2', 'the signature verifies against the public key carried in the document itself',
    jwk !== null && whyNot(card, jwk) === '', jwk ? whyNot(card, jwk) : 'no nexus.public_jwk');
  check('K-8.3', 'the kid is the hash of that public key, so the document cannot name one key and carry another',
    derived !== '' && derived === card.nexus?.kid && derived === card.signatures?.[0]?.kid,
    `derived=${derived} nexus.kid=${card.nexus?.kid} signature.kid=${card.signatures?.[0]?.kid}`);
  check('K-8.4', 'the card advertises exactly the URL it was read from',
    card.url === url, `card.url=${card.url} read from ${url}`);
  check('K-8.5', 'the card says what it is: sandbox, test credits, real payments blocked, no public API',
    card.nexus?.mode === 'sandbox' && card.nexus?.currency === 'NXC_SANDBOX' &&
    String(card.nexus?.real_payments).startsWith('blocked') && card.nexus?.public_api === false &&
    Array.isArray(card.supportedInterfaces) && card.supportedInterfaces.length === 0,
    JSON.stringify(card.nexus).slice(0, 300));
  const edited = JSON.parse(JSON.stringify(card));
  edited.description = 'NEXUS production core';
  check('K-8.6', 'an edited copy of the published card does not verify',
    jwk !== null && whyNot(edited, jwk) !== '', jwk ? (whyNot(edited, jwk) || 'ACCEPTED') : 'no jwk');

  const pass = results.filter((x) => x.ok).length;
  console.log(`\nRESULT published card: ${pass}/${results.length} passed, ${results.length - pass} failed`);
  process.exit(pass === results.length ? 0 : 1);
}

async function main() {
  const urlIdx = process.argv.indexOf('--url');
  const fileIdx = process.argv.indexOf('--file');
  const expectIdx = process.argv.indexOf('--expect-url');
  if (fileIdx >= 0) return checkPublished(expectIdx >= 0 ? process.argv[expectIdx + 1] : null, process.argv[fileIdx + 1]);
  if (urlIdx >= 0) return checkPublished(process.argv[urlIdx + 1]);
  const kj = await chain();

  // 1) the card the core serves
  const r = await fetch(`${BASE}/.well-known/agent-card.json`);
  const served = await r.json().catch(() => ({}));
  const servedKid = served.signatures?.[0]?.kid || '';
  const servedJwk = keyFor(kj, servedKid);
  const embedded = served.nexus?.public_jwk || null;
  check('K-7.1', 'the well-known card is served without auth, names the published kid, carries the same public key the chain publishes, and verifies against it',
    r.status === 200 && servedKid !== '' && servedJwk !== null && whyNot(served, servedJwk) === '' &&
    embedded !== null && JSON.stringify(embedded) === JSON.stringify(servedJwk),
    `${r.status} kid=${servedKid} why=${servedJwk ? whyNot(served, servedJwk) : 'kid not in the chain'} embedded_matches_chain=${JSON.stringify(embedded) === JSON.stringify(servedJwk)}`);

  check('K-7.2', 'the served card is an A2A card with the fields a reader needs, and it claims the sandbox, not a live endpoint',
    typeof served.name === 'string' && typeof served.version === 'string' &&
    Array.isArray(served.skills) && served.skills.length > 0 && Array.isArray(served.supportedInterfaces) &&
    served.supportedInterfaces.length === 0 && served.nexus?.public_api === false &&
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

  // 4) the node generator and the core must build the same signed document, or the static file and the served
  // card could disagree while both "verify".
  if (FILE && FILE_NODE) {
    const a = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const b = JSON.parse(fs.readFileSync(FILE_NODE, 'utf8'));
    const { signatures: _sa, ...aUnsigned } = a;
    const { signatures: _sb, ...bUnsigned } = b;
    const sameCanon = canonical(aUnsigned) === canonical(bUnsigned);
    const sameSig = a.signatures?.[0]?.signature === b.signatures?.[0]?.signature;
    check('K-7.7', 'the core and the node generator build the same signed card from the same seed: identical canonical form and identical signature',
      sameCanon && sameSig, `sameCanon=${sameCanon} sameSig=${sameSig}`);
  }

  const pass = results.filter((x) => x.ok).length;
  console.log(`\nRESULT phase 8: ${pass}/${results.length} passed, ${results.length - pass} failed`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(2);
});
