// ADR-039 live checks for the receipt key chain. Three things only a process restart can prove:
//   K-1  a persistent seed names the same kid after a restart, the chain does not grow, and a receipt issued
//        before the restart still verifies under the key the restarted core publishes.
//   K-2  a rotation (new seed + NEXUS_RECEIPT_KEY_PREV) adds one attested key, retires the old one, and the
//        old receipt keeps verifying: a retired key stops signing, it never stops verifying.
//   K-3  the table refuses history rewrites (guard trigger), and a chain broken behind the API's back is
//        reported (chain_ok false, broken_at names the key), never silently accepted.
// The driver scripts/run_keychain_e2e.sh owns the restarts and the seeds; each phase is one server start.
// Usage: KC_PHASE=1|2|3|4 KC_STATE=/tmp/keychain-state.json node sim/keychain_e2e.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Nexus, SandboxAgent, canonical, sha256hex, money, mintSuiteTokens } from './nexus_client.mjs';
import { A } from './agents.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const PHASE = Number(process.env.KC_PHASE || 1);
const STATE = process.env.KC_STATE || '/tmp/keychain-state.json';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
// ADR-041 step 2: minted scoped tokens for the admin calls, so the script does not run on the root token.
await mintSuiteTokens(nx, 'keychain-e2e');
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 500)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { env: { ...process.env, PGTZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const sqlTry = (q) => { try { return { ok: true, out: sql(q) }; } catch (e) { return { ok: false, out: String(e.stderr || e).replace(/\s+/g, ' ').slice(0, 200) }; } };
const keys = async () => (await nx.raw('GET', '/v1/nexus/keys')).json;
const single = async () => (await nx.raw('GET', '/v1/nexus/key')).json;
const pubOf = (jwk) => crypto.createPublicKey({ key: jwk, format: 'jwk' });
const DAY = 86_400;

// A receipt is signed over the canonical form of every field except nexus_signature. Verifying it here, with
// node's own Ed25519, is the point: the server does not get to grade its own signature.
function receiptVerifies(rc, jwk) {
  const { nexus_signature, ...unsigned } = rc || {};
  if (!nexus_signature || !jwk) return false;
  try { return crypto.verify(null, Buffer.from(canonical(unsigned)), pubOf(jwk), Buffer.from(nexus_signature, 'base64url')); } catch { return false; }
}

// Same payload the core rebuilds in auth::attestation_payload, verified against the predecessor's public key.
function attestationVerifies(att, kid, jwk, createdEpoch, prevKid, prevJwk) {
  if (!att || att.signed_by_kid !== prevKid) return 'signed_by_kid';
  const payload = { purpose: 'nexus-key-attestation', kid, jwk, created_at_epoch: createdEpoch, previous_kid: prevKid };
  const canon = canonical(payload);
  if (att.payload_sha256 !== sha256hex(canon)) return 'payload_sha256';
  try {
    if (!crypto.verify(null, Buffer.from(canon), pubOf(prevJwk), Buffer.from(att.signature, 'base64url'))) return 'signature';
  } catch { return 'signature_error'; }
  return '';
}

// The same receipt check for an ES256 key: node's own ECDSA over the JWS wire form (ieee-p1363). A verifier
// that only knows Ed25519 must fail on this signature, which is the point of checking both ways.
function receiptVerifiesEs256(rc, jwk) {
  const { nexus_signature, ...unsigned } = rc || {};
  if (!nexus_signature || !jwk) return false;
  try {
    return crypto.verify('sha256', Buffer.from(canonical(unsigned)), { key: pubOf(jwk), dsaEncoding: 'ieee-p1363' }, Buffer.from(nexus_signature, 'base64url'));
  } catch { return false; }
}

// An attestation whose signer may be either algorithm: the chain is algorithm-agile, so the check picks the
// algorithm the predecessor's own row names, never one the attestation claims for itself.
function attestationVerifiesAny(att, kid, jwk, createdEpoch, prevKid, prevJwk, prevAlg) {
  if (!att || att.signed_by_kid !== prevKid) return 'signed_by_kid';
  const payload = { purpose: 'nexus-key-attestation', kid, jwk, created_at_epoch: createdEpoch, previous_kid: prevKid };
  const canon = canonical(payload);
  if (att.payload_sha256 !== sha256hex(canon)) return 'payload_sha256';
  try {
    const sig = Buffer.from(att.signature, 'base64url');
    const ok = prevAlg === 'ES256'
      ? crypto.verify('sha256', Buffer.from(canon), { key: pubOf(prevJwk), dsaEncoding: 'ieee-p1363' }, sig)
      : crypto.verify(null, Buffer.from(canon), pubOf(prevJwk), sig);
    return ok ? '' : 'signature';
  } catch { return 'signature_error'; }
}

const save = (o) => fs.writeFileSync(STATE, JSON.stringify(o, null, 2));
const load = () => JSON.parse(fs.readFileSync(STATE, 'utf8'));

async function sandboxTask() {
  const org = await nx.adminCall('POST', '/v1/sandbox/orgs', { name: 'keychain-' + crypto.randomUUID().slice(0, 8) });
  if (org.status !== 201) throw new Error('org ' + org.text);
  const o = { id: org.json.org_id, token: org.json.dev_token };
  await nx.adminCall('POST', '/v1/sandbox/credits', { org_id: o.id, amount_micro: 5_000_000 });
  // A task needs an active budget policy before it can be opened (POLICY_DENIED otherwise).
  const pol = await nx.orgCall(o.token, 'POST', '/v1/policies', { per_task_max: money(5_000_000), daily_max: money(50_000_000), monthly_max: money(100_000_000) });
  if (pol.status !== 201) throw new Error('policy ' + pol.text);
  // The handle is unique per call: phases 1 and 9 both create a task against the same database, and a fixed
  // handle makes the second registration a 409 HANDLE_TAKEN.
  const a = new SandboxAgent(nx, 'kc-requester-' + crypto.randomUUID().slice(0, 8), 'Keychain Requester');
  await a.register(o.id, o.token);
  const v = await a.verifyEndpoint(); // an unverified agent cannot open a task (AGENT_NOT_ACTIVE)
  if (v.status !== 200) throw new Error('verify ' + v.text);
  // GR-5: a sandbox task may only target loopback, and this task is never delivered, only receipted.
  const t = await a.call('POST', '/v1/tasks', A.taskBody('http://127.0.0.1:18090/', { budget: 5_000_000 }));
  if (t.status !== 201) throw new Error('task ' + t.text);
  return { org: o, agent: a, task: t.json };
}

async function phase1() {
  const kj = await keys();
  const chain = Array.isArray(kj.chain) ? kj.chain : [];
  const g = chain[0] || {};
  check('K-1.0', 'a fresh database starts with exactly one published key: the genesis key, unattested, chain_ok, rotation due in 90 days',
    chain.length === 1 && kj.active_kid === g.kid && g.attestation === null && g.retired_at === null && kj.chain_ok === true && kj.broken_at === null &&
    kj.active && kj.active.rotation_due_epoch === g.created_at_epoch + 90 * DAY,
    `chain=${chain.length} active=${kj.active_kid} ${JSON.stringify(kj).slice(0, 240)}`);

  const { org, agent, task } = await sandboxTask();
  const rc = await agent.call('GET', `/v1/tasks/${task.id}/receipt`);
  const rec = rc.json || {};
  check('K-1.1', 'a receipt names the published kid and verifies under the published public key',
    rc.status === 200 && rec.nexus_kid === g.kid && receiptVerifies(rec, g.jwk), `${rc.status} ${JSON.stringify(rec).slice(0, 300)}`);

  save({ task_id: task.id, kid: g.kid, jwk: g.jwk, receipt: rec, chain_len: chain.length, created_at_epoch: g.created_at_epoch });
}

async function phase2() {
  const st = load();
  const kj = await keys();
  const chain = Array.isArray(kj.chain) ? kj.chain : [];
  const one = await single();
  check('K-1.2', 'after a restart with the same seed the core signs with the same key: same kid, same chain, no second row',
    kj.active_kid === st.kid && one.kid === st.kid && chain.length === st.chain_len && kj.chain_ok === true &&
    chain[0].kid === st.kid && chain[0].created_at_epoch === st.created_at_epoch,
    `active=${kj.active_kid} single=${one.kid} chain=${chain.length} was=${st.chain_len} ${JSON.stringify(kj).slice(0, 240)}`);

  check('K-1.3', 'the receipt issued before the restart still verifies against the key the restarted core publishes',
    receiptVerifies(st.receipt, chain.find((c) => c.kid === st.kid)?.jwk), 'receipt signature does not verify after restart');
}

async function phase3() {
  const st = load();
  const kj = await keys();
  const chain = Array.isArray(kj.chain) ? kj.chain : [];
  const one = await single();
  const old = chain.find((c) => c.kid === st.kid) || {};
  const fresh = chain.find((c) => c.kid === kj.active_kid) || {};
  const why = attestationVerifies(fresh.attestation, fresh.kid, fresh.jwk, fresh.created_at_epoch, old.kid, old.jwk);

  check('K-2.1', 'a rotation adds exactly one key, and that key is attested by its predecessor: payload rebuilds and the signature verifies',
    chain.length === st.chain_len + 1 && kj.active_kid !== st.kid && fresh.attestation !== null && why === '' && fresh.alg === 'EdDSA',
    `chain=${chain.length} active=${kj.active_kid} old=${st.kid} attestation=${why || 'ok'} ${JSON.stringify(fresh.attestation).slice(0, 200)}`);

  check('K-2.2', 'the outgoing key is retired and stays published; the incoming key is active and unretired; chain_ok; its rotation date is 90 days out',
    old.retired_at !== null && fresh.retired_at === null && kj.chain_ok === true && kj.broken_at === null &&
    kj.active.rotation_due_epoch === fresh.created_at_epoch + 90 * DAY && one.kid === kj.active_kid,
    `old.retired=${old.retired_at} fresh.retired=${fresh.retired_at} ok=${kj.chain_ok} single=${one.kid} ${JSON.stringify(kj.active)}`);

  check('K-2.3', 'a receipt signed by the retired key still verifies under the published chain: rotation does not invalidate history',
    receiptVerifies(st.receipt, old.jwk), 'old receipt does not verify after rotation');
}

async function phase4() {
  const st = load();
  const kj0 = await keys();
  const chain = Array.isArray(kj0.chain) ? kj0.chain : [];
  const old = chain.find((c) => c.kid === st.kid) || {};
  const fresh = chain.find((c) => c.kid === kj0.active_kid) || {};
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

  const rewrite = sqlTry(`UPDATE nexus_keys SET public_jwk = public_jwk || '{"tampered":true}'::jsonb WHERE kid=${q(old.kid)}`);
  const del = sqlTry(`DELETE FROM nexus_keys WHERE kid=${q(old.kid)}`);
  const attest = sqlTry(`UPDATE nexus_keys SET attestation = '{"tampered":true}'::jsonb WHERE kid=${q(fresh.kid)}`);
  const kidChange = sqlTry(`UPDATE nexus_keys SET kid = kid || '-x' WHERE kid=${q(old.kid)}`);
  check('K-3.1', 'the guard trigger refuses every rewrite of published history: changing public_jwk, deleting a key, replacing an attestation, renaming a kid',
    !rewrite.ok && !del.ok && !attest.ok && !kidChange.ok, `rewrite=${rewrite.ok} delete=${del.ok} attestation=${attest.ok} kid=${kidChange.ok}`);

  // A database superuser can drop the guard, so the API must still notice a chain that no longer rebuilds.
  const tamper = sqlTry(`ALTER TABLE nexus_keys DISABLE TRIGGER nexus_keys_guard;
    UPDATE nexus_keys SET attestation = jsonb_set(attestation, '{signature}', '"AAAA"'::jsonb) WHERE kid=${q(fresh.kid)};
    ALTER TABLE nexus_keys ENABLE TRIGGER nexus_keys_guard;`);
  const broken = await keys();
  const restore = sqlTry(`ALTER TABLE nexus_keys DISABLE TRIGGER nexus_keys_guard;
    UPDATE nexus_keys SET attestation = ${q(JSON.stringify(fresh.attestation))}::jsonb WHERE kid=${q(fresh.kid)};
    ALTER TABLE nexus_keys ENABLE TRIGGER nexus_keys_guard;`);
  const healed = await keys();
  check('K-3.2', 'a forged attestation (written as DB superuser, guard dropped) is reported: chain_ok false, broken_at names that key; restoring it returns the chain to ok',
    tamper.ok && broken.chain_ok === false && broken.broken_at === fresh.kid && restore.ok && healed.chain_ok === true && healed.broken_at === null,
    `tamper=${tamper.ok} broken=${broken.chain_ok}/${broken.broken_at} restore=${restore.ok} healed=${healed.chain_ok}/${healed.broken_at}`);
}

// K-5: no seed. The core must still start and sign, but the ephemeral key must stay out of the chain: one start
// without a seed may not damage an append-only table.
async function phase5() {
  const st = load();
  const kj = await keys();
  const chain = Array.isArray(kj.chain) ? kj.chain : [];
  const one = await single();
  const log = process.env.NEXUS_SERVER_LOG && fs.existsSync(process.env.NEXUS_SERVER_LOG) ? fs.readFileSync(process.env.NEXUS_SERVER_LOG, 'utf8') : '';
  const warned = /is ephemeral, is NOT added to the key chain/.test(log);
  // The core signs with the ephemeral key, so active_kid names it; the point is that the chain does not.
  check('K-5.1', 'with no seed the core starts and signs with an ephemeral key that is not in the chain: chain unchanged, chain_ok still true, and the start says so',
    one.kid === kj.active_kid && !chain.some((c) => c.kid === one.kid) && chain.length === st.chain_len + 1 && kj.chain_ok === true && warned,
    `single=${one.kid} active=${kj.active_kid} chain=${chain.length} ok=${kj.chain_ok} warned=${warned}`);
}

// K-6: the supported rotation path. The driver ran `rotate-receipt-key --out <file>` and restarted the core
// with the seed from that file. Deriving the kid from the file here proves the seed the subcommand wrote is
// the key the core is now signing with, without ever comparing the seed itself.
async function phase7() {
  const st = load();
  const kj = await keys();
  const chain = Array.isArray(kj.chain) ? kj.chain : [];
  const one = await single();
  const file = process.env.KC_ROTATED_SEED_FILE;
  const seed = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
  let kid = '';
  try {
    const raw = Buffer.from(seed, 'base64url');
    const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), raw]), format: 'der', type: 'pkcs8' });
    const x = crypto.createPublicKey(priv).export({ format: 'jwk' }).x;
    kid = 'nexus-' + crypto.createHash('sha256').update(Buffer.from(x, 'base64url')).digest('hex').slice(0, 12);
  } catch (e) {
    kid = 'unreadable:' + String(e).slice(0, 80);
  }
  const fresh = chain.find((c) => c.kid === kid) || {};
  const prevKid = (fresh.attestation && fresh.attestation.signed_by_kid) || '';
  const prev = chain.find((c) => c.kid === prevKid) || {};
  const why = attestationVerifies(fresh.attestation, fresh.kid, fresh.jwk, fresh.created_at_epoch, prev.kid, prev.jwk);

  check('K-6.6', 'the seed the subcommand wrote is the key the restarted core signs with: the kid derived from the file is the published active kid, one row was added, and its attestation verifies against its predecessor',
    kid === kj.active_kid && one.kid === kid && chain.length === st.chain_len + 2 && fresh.attestation != null && why === '',
    `derived=${kid} active=${kj.active_kid} single=${one.kid} chain=${chain.length} was=${st.chain_len} attestation=${why || 'ok'}`);

  check('K-6.7', 'the key it replaced is retired and stays published, the new key is unretired with a 90-day rotation date, and chain_ok is still true',
    prev.kid !== '' && prev.retired_at !== null && fresh.retired_at === null && fresh.alg === 'EdDSA' && kj.chain_ok === true && kj.broken_at === null &&
    kj.active.rotation_due_epoch === fresh.created_at_epoch + 90 * DAY,
    `prev=${prev.kid}/${prev.retired_at} fresh.retired=${fresh.retired_at} ok=${kj.chain_ok}/${kj.broken_at} ${JSON.stringify(kj.active)}`);

  check('K-6.8', 'the receipt issued before both rotations still verifies: the supported path widens nothing about history',
    receiptVerifies(st.receipt, chain.find((c) => c.kid === st.kid)?.jwk), 'genesis receipt does not verify after two rotations');
}

// K-9: an ES256 key in the chain. The driver rotated to a P-256 key (`rotate-receipt-key --alg ES256`) and
// restarted the core with NEXUS_RECEIPT_KEY_ALG=ES256. This phase proves what the algorithm change must not
// break: an Ed25519 key attests a P-256 key, a P-256 receipt verifies with node's own ECDSA, an Ed25519
// verifier does not accept it, and every receipt issued before the change still verifies.
async function phase9() {
  const st = load();
  const kj = await keys();
  const chain = Array.isArray(kj.chain) ? kj.chain : [];
  const one = await single();
  const es = chain.find((c) => c.kid === kj.active_kid) || {};
  const predKid = (es.attestation && es.attestation.signed_by_kid) || '';
  const pred = chain.find((c) => c.kid === predKid) || {};
  const why = attestationVerifiesAny(es.attestation, es.kid, es.jwk, es.created_at_epoch, predKid, pred.jwk, pred.alg);

  check('K-9.3', 'the active receipt key is ES256: its chain row and GET /v1/nexus/key both say ES256, its JWK is EC/P-256, and chain_ok still holds',
    es.alg === 'ES256' && es.jwk && es.jwk.kty === 'EC' && es.jwk.crv === 'P-256' && one.alg === 'ES256' && one.kid === es.kid && kj.chain_ok === true && kj.broken_at === null,
    `active=${kj.active_kid} alg=${es.alg} jwk=${es.jwk && es.jwk.kty}/${es.jwk && es.jwk.crv} single=${one.alg} ok=${kj.chain_ok}/${kj.broken_at}`);

  // Four links by now: genesis, the K-2 rotation (SEED2), the key rotate-receipt-key added (SEED3), and this
  // ES256 key. The count is exact so a stray extra row cannot hide here.
  check('K-9.4', 'an Ed25519 predecessor attests the P-256 key: the payload rebuilds and the Ed25519 signature verifies across algorithms',
    pred.alg === 'EdDSA' && es.attestation != null && why === '' && chain.length === st.chain_len + 3 && chain[chain.length - 1].kid === es.kid,
    `pred=${predKid}/${pred.alg} chain=${chain.length} was=${st.chain_len} last=${chain[chain.length - 1] && chain[chain.length - 1].kid} attestation=${why || 'ok'}`);

  const { agent, task } = await sandboxTask();
  const rc = await agent.call('GET', `/v1/tasks/${task.id}/receipt`);
  const rec = rc.json || {};
  check('K-9.5', "a receipt signed by the ES256 key names it and verifies with node's own ECDSA over the published EC JWK (an Ed25519 verifier rejects it)",
    rc.status === 200 && rec.nexus_kid === es.kid && receiptVerifiesEs256(rec, es.jwk) && !receiptVerifies(rec, es.jwk),
    `${rc.status} kid=${rec.nexus_kid} want=${es.kid} ${JSON.stringify(rec).slice(0, 240)}`);

  check('K-9.6', 'the Ed25519 receipt issued on the first start still verifies under the genesis key: the algorithm change touched no history',
    receiptVerifies(st.receipt, (chain.find((c) => c.kid === st.kid) || {}).jwk), 'genesis receipt does not verify after the ES256 rotation');

  const cr = await nx.raw('GET', '/.well-known/agent-card.json');
  const card = cr.json || {};
  const sig = (card.signatures || [])[0] || {};
  const { signatures, ...unsignedCard } = card;
  let cardOk = false;
  try {
    cardOk = crypto.verify('sha256', Buffer.from(canonical(unsignedCard)), { key: pubOf(card.nexus && card.nexus.public_jwk), dsaEncoding: 'ieee-p1363' }, Buffer.from(sig.signature, 'base64url'));
  } catch { cardOk = false; }
  check('K-9.7', 'the served agent card is signed ES256, says so in its body and its signature, and verifies with the key it carries',
    sig.alg === 'ES256' && card.nexus && card.nexus.alg === 'ES256' && card.nexus.public_jwk && card.nexus.public_jwk.kty === 'EC' && sig.kid === es.kid && cardOk,
    `alg=${sig.alg}/${card.nexus && card.nexus.alg} kty=${card.nexus && card.nexus.public_jwk && card.nexus.public_jwk.kty} kid=${sig.kid}/${es.kid} ok=${cardOk}`);
}

async function main() {
  console.log(`# ADR-039 key chain live checks | phase ${PHASE} | core ${BASE} | ${new Date().toISOString()}`);
  if (PHASE === 1) await phase1();
  else if (PHASE === 2) await phase2();
  else if (PHASE === 3) await phase3();
  else if (PHASE === 4) await phase4();
  else if (PHASE === 5) await phase5();
  else if (PHASE === 7) await phase7();
  else if (PHASE === 9) await phase9();
  else throw new Error('KC_PHASE must be 1, 2, 3, 4, 5, 7 or 9');
  const pass = results.filter((r) => r.ok).length;
  console.log(`\nRESULT phase ${PHASE}: ${pass}/${results.length} passed, ${results.length - pass} failed`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
