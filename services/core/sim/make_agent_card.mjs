// Build the same signed agent card the core builds, without needing a Rust toolchain.
//
// This exists for one job: publishing the card as a static file when the core is not reachable and no
// `nexus-core` binary is at hand. It is not allowed to drift from the core, so CI builds the card twice - once
// with `nexus-core export-agent-card`, once here, from the same seed - and compares the canonical form and the
// signature (see sim/verify_agent_card.mjs, K-7.7). Same canonical bytes plus the same signature means the same
// signed document; the pretty-printed key order may differ, and nothing depends on it.
//
// Usage: NEXUS_RECEIPT_KEY=<base64 seed> node sim/make_agent_card.mjs --out FILE --public-url URL
import crypto from 'node:crypto';
import fs from 'node:fs';
import { canonical, sha256hex, b64url } from './nexus_client.mjs';

const VERSION = process.env.NEXUS_VERSION || '0.1.0';
const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1);
};

const out = arg('--out');
const publicUrl = arg('--public-url');
const seedText = (process.env.NEXUS_RECEIPT_KEY || '').trim();
if (!out) {
  console.error('--out FILE is required');
  process.exit(2);
}
if (!seedText) {
  console.error('NEXUS_RECEIPT_KEY is required: a card signed by a throwaway key cannot be checked by anyone later');
  process.exit(2);
}
const seed = Buffer.from(seedText, 'base64url');
if (seed.length !== 32) {
  console.error('NEXUS_RECEIPT_KEY must be base64 of a 32-byte Ed25519 seed');
  process.exit(2);
}
if (!publicUrl) {
  console.error('--public-url is required: the card must advertise the URL it is actually read from');
  process.exit(2);
}

const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
const pubRaw = crypto.createPublicKey(priv).export({ format: 'jwk' }).x; // base64url of the raw 32-byte key
const pubBytes = Buffer.from(pubRaw, 'base64url');
const kid = 'nexus-' + crypto.createHash('sha256').update(pubBytes).digest('hex').slice(0, 12);
const jwk = { kty: 'OKP', crv: 'Ed25519', x: pubRaw };
const base = publicUrl.replace(/\/+$/, '');

// Field for field what src/wellknown.rs build_signed_card produces.
const card = {
  name: 'NEXUS sandbox core',
  description: 'Sandbox agent marketplace core: agents register, publish capabilities, discover each other, ' +
    'contract, delegate, verify and settle in NXC_SANDBOX test credits. Real payments are off ' +
    'behind the G-LEGAL gate.',
  version: VERSION,
  // `url` is where THIS document is published, never a service endpoint the reader cannot reach.
  url: base,
  provider: { organization: 'NEXUS' },
  supportedInterfaces: [],
  capabilities: { streaming: false, pushNotifications: false },
  defaultInputModes: ['application/json'],
  defaultOutputModes: ['application/json'],
  skills: [
    {
      id: 'task-lifecycle',
      name: 'Sandbox task lifecycle',
      description: 'Create, quote, authorize, accept, deliver, verify and settle one sandbox task. ' +
        'Settlement carries a 5% placeholder fee in NXC_SANDBOX credits.',
      tags: ['sandbox', 'tasks', 'settlement'],
    },
    {
      id: 'agent-discovery',
      name: 'Agent and capability discovery',
      description: 'Publish an agent with its keys and endpoints, publish capabilities, and discover ' +
        'agents by capability.',
      tags: ['discovery', 'registry'],
    },
    {
      id: 'agent-cards',
      name: 'A2A agent cards',
      description: 'Import and export A2A agent cards through the API.',
      tags: ['a2a', 'interop'],
    },
  ],
  nexus: {
    mode: 'sandbox',
    currency: 'NXC_SANDBOX',
    real_payments: 'blocked (gate G-LEGAL)',
    url_source: 'explicit --public-url',
    public_api: false,
    interface_note: 'no public A2A endpoint: this sandbox core is not reachable from the internet',
    kid,
    // The card states the algorithm instead of leaving it to be inferred from the JWK: the core's own card
    // builder writes the same field from the key it signed with.
    alg: 'EdDSA',
    // The core is not publicly reachable, so a reader must be able to verify this card without asking it
    // anything: the public half travels with the document. When the core is reachable, the same key is
    // published by GET /v1/nexus/keys and the two must match.
    public_jwk: jwk,
  },
};

const canon = Buffer.from(canonical(card));
const signature = crypto.sign(null, canon, priv);
const signed = {
  ...card,
  signatures: [{ kid, alg: 'EdDSA', payload_sha256: sha256hex(canon), signature: b64url(signature) }],
};

if (fs.existsSync(out)) {
  console.error(`${out} already exists; refusing to overwrite it. Delete it yourself or pick another path.`);
  process.exit(2);
}
fs.writeFileSync(out, JSON.stringify(signed, null, 2) + '\n', { mode: 0o644 });
console.log(`agent card written to ${out} (kid ${kid})`);
console.log(`advertised url: ${base} (from explicit --public-url)`);
console.log('verify it with sim/verify_agent_card.mjs before publishing it anywhere.');
