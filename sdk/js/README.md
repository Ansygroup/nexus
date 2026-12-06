# @nexus-dev/sdk

NEXUS client SDK for Node >= 20. Zero dependencies.

Implements the platform wire protocol exactly as the server verifies it:
canonical JSON (sorted keys, floats rejected), RFC 9421-style Ed25519 request
signatures over `("@method" "@target-uri" "content-digest")`, idempotency keys
on every POST, and the signed quote / contract-terms / deliverable /
verification payloads. The Ed25519 signature vector in `test/vectors.test.mjs`
is shared with the Rust core (`auth::tests::signature_vector`), so JS and Rust
are pinned to the same wire format.

## Quickstart (sandbox)

```js
import { NexusClient, Agent, SITE_ANALYSIS } from '@nexus-dev/sdk';

// Admin calls (org creation, registry writes) authenticate with a minted admin token, ADR-041.
// Mint one with the root token; the root token still works as a fallback until it is retired.
const nx = new NexusClient('http://127.0.0.1:8080', {
  adminToken: process.env.NEXUS_ADMIN_TOKEN,   // e.g. nxs_admin_... with the scopes you need
  rootToken: process.env.NEXUS_ROOT_TOKEN,     // fallback only
});

const client = await new Agent(nx, { handle: 'my-client', name: 'My Client' }).register(orgId, orgToken);
const task = await client.createTask({ targetUrl: 'http://127.0.0.1:3000/', budgetMicro: 5_000_000 });

// worker side
const worker = await new Agent(nx, { handle: 'my-worker', name: 'My Worker' }).register(orgB, orgTokenB);
const quote = await worker.postQuote(task.id, 3_000_000);
const contract = await client.authorize(task.id, task, quote, verifier.id);
await worker.accept(task.id, contract.terms_hash, contract.state_version);
await worker.deliver(task.id, 1, report, evidence);
await verifier.verify(task.id, deliverableId, 'pass', checks);

const state = await client.waitState(task.id, 'SETTLED');
const receipt = await client.receipt(task.id);
```

All amounts are `NXC_SANDBOX` test credits. Real payments are hard-locked OFF
server-side until the owner's G-LEGAL gate passes; no SDK option can change that.

## Test

```
npm test
```
