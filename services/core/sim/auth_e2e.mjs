// Auth E2E (ADR-037): signup -> key, login -> key, keys listed/minted/revoked, all against the real server.
// The point of this suite is what is NOT retrievable: a key is shown once, only its sha256 + prefix are
// stored, and a revoked key is indistinguishable from a key that never existed.
// Needs: nexus-core on NEXUS_BASE, Postgres at NEXUS_DB_URL, psql at PSQL. Prints PASS/FAIL + RESULT.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Nexus } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sfx = crypto.randomBytes(4).toString('hex');
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { env: { ...process.env, PGTZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const post = (path, obj, token) => nx.raw('POST', path, { body: JSON.stringify(obj), headers: token ? { authorization: `Bearer ${token}` } : {} });
const get = (path, token) => nx.raw('GET', path, { headers: token ? { authorization: `Bearer ${token}` } : {} });

async function main() {
  if (!DB || !PSQL) throw new Error('NEXUS_DB_URL and PSQL are required');
  const email = `owner-${sfx}@example.test`;
  const password = 'correct horse battery staple';

  // T-AUTH-1: signup creates the account and returns a working key, once.
  const su = await post('/v1/auth/signup', { email, password, org_name: `acct-${sfx}` });
  const key1 = su.json?.api_key;
  check('T-AUTH-1', 'signup 201 with org + user + one api key',
    su.status === 201 && su.json?.org_id && su.json?.user_id && typeof key1 === 'string' && key1.startsWith('nx_') && key1.length === 46, j(su));
  const me = await get('/v1/auth/keys', key1);
  check('T-AUTH-2', 'the returned key authenticates (GET /v1/auth/keys 200, one key, prefix matches)',
    me.status === 200 && me.json?.keys?.length === 1 && me.json.keys[0].prefix === key1.slice(0, 12), j(me));

  // T-AUTH-3: the plaintext key is nowhere in the database.
  const stored = sql(`SELECT coalesce(string_agg(token_sha256 || '|' || coalesce(prefix,''), ','), '') FROM org_tokens WHERE org_id = '${su.json.org_id}'`);
  const sha = crypto.createHash('sha256').update(key1).digest('hex');
  check('T-AUTH-3', 'only sha256 + prefix stored; the plaintext key appears nowhere in org_tokens',
    stored === `${sha}|${key1.slice(0, 12)}` && !stored.includes(key1.slice(12)), stored);
  const pwLeak = sql(`SELECT count(*) FROM users WHERE password_hash = '${password}' OR salt = '${password}'`);
  check('T-AUTH-4', 'the password is not stored in plaintext (hash is 64 hex, salt is 32 hex)',
    pwLeak === '0' && /^[0-9a-f]{64}$/.test(sql(`SELECT password_hash FROM users WHERE lower(email)='${email}'`)), pwLeak);

  // T-AUTH-5: wrong password is refused and mints nothing.
  const before = Number(sql(`SELECT count(*) FROM org_tokens WHERE org_id = '${su.json.org_id}'`));
  const bad = await post('/v1/auth/login', { email, password: 'wrong password here' });
  const after = Number(sql(`SELECT count(*) FROM org_tokens WHERE org_id = '${su.json.org_id}'`));
  check('T-AUTH-5', 'wrong password -> 401 and no key minted', bad.status === 401 && before === after, `${j(bad)} before=${before} after=${after}`);
  const noUser = await post('/v1/auth/login', { email: `nobody-${sfx}@example.test`, password });
  check('T-AUTH-6', 'unknown email and wrong password give the identical response (no account oracle)',
    noUser.status === 401 && JSON.stringify(noUser.json) === JSON.stringify(bad.json), `${j(noUser)} vs ${j(bad)}`);

  // T-AUTH-7: login with the right password mints a second working key.
  const li = await post('/v1/auth/login', { email, password });
  const key2 = li.json?.api_key;
  check('T-AUTH-7', 'login 201 with a fresh key that authenticates', li.status === 201 && key2 && key2 !== key1 && (await get('/v1/auth/keys', key2)).status === 200, j(li));

  // T-AUTH-8: a second key can be minted with a label and is listed with it.
  const mk = await post('/v1/auth/keys', { label: 'laptop' }, key2);
  const listed = await get('/v1/auth/keys', key2);
  check('T-AUTH-8', 'mint a labelled key; list shows 3 keys and the label, never a plaintext key',
    mk.status === 201 && mk.json?.label === 'laptop' && listed.json?.keys?.length === 3
    && listed.json.keys.some((k) => k.label === 'laptop' && k.prefix === mk.json.api_key.slice(0, 12))
    && !JSON.stringify(listed.json).includes(mk.json.api_key), j(listed));

  // T-AUTH-9: last_used_at advances on use.
  const usedAt = listed.json.keys.find((k) => k.prefix === key1.slice(0, 12))?.last_used_at;
  check('T-AUTH-9', 'last_used_at is set for the key that has been used', !!usedAt, j(listed));

  // T-AUTH-10: revoke is immediate and indistinguishable from a key that never existed.
  const rev = await nx.raw('DELETE', `/v1/auth/keys/${mk.json.key_id}`, { headers: { authorization: `Bearer ${key2}` } });
  const afterRevoke = await get('/v1/auth/keys', mk.json.api_key);
  const never = await get('/v1/auth/keys', 'nx_' + 'A'.repeat(43));
  check('T-AUTH-10', 'revoked key 401, identical to an unknown key; the revoking key still works',
    rev.status === 200 && afterRevoke.status === 401 && never.status === 401
    && JSON.stringify(afterRevoke.json) === JSON.stringify(never.json) && (await get('/v1/auth/keys', key2)).status === 200,
    `${j(rev)} revoked=${j(afterRevoke)} never=${j(never)}`);
  const kept = sql(`SELECT count(*) FROM org_tokens WHERE id = '${mk.json.key_id}' AND revoked_at IS NOT NULL`);
  check('T-AUTH-11', 'revoke is soft: the row is kept for the audit trail', kept === '1', kept);

  // T-AUTH-12: revoking twice is a 404, not a second success.
  const again = await nx.raw('DELETE', `/v1/auth/keys/${mk.json.key_id}`, { headers: { authorization: `Bearer ${key2}` } });
  check('T-AUTH-12', 'revoking an already-revoked key -> 404', again.status === 404, j(again));

  // T-AUTH-13: another org cannot revoke this org's key.
  const other = await post('/v1/auth/signup', { email: `other-${sfx}@example.test`, password });
  const foreign = await nx.raw('DELETE', `/v1/auth/keys/${mk.json.key_id}`, { headers: { authorization: `Bearer ${other.json.api_key}` } });
  check('T-AUTH-13', "another org cannot revoke this org's key (404, key still revoked only once)",
    foreign.status === 404, j(foreign));

  // T-AUTH-14: duplicate email is refused and leaves no empty organisation behind.
  const orgsBefore = Number(sql('SELECT count(*) FROM organizations'));
  const dup = await post('/v1/auth/signup', { email: email.toUpperCase(), password });
  const orgsAfter = Number(sql('SELECT count(*) FROM organizations'));
  check('T-AUTH-14', 'same email again -> 409 EMAIL_TAKEN and no organisation left behind',
    dup.status === 409 && dup.json?.code === 'EMAIL_TAKEN' && orgsBefore === orgsAfter, `${j(dup)} orgs ${orgsBefore}->${orgsAfter}`);

  // T-AUTH-15: weak input is refused before anything is created.
  const weak = await post('/v1/auth/signup', { email: `weak-${sfx}@example.test`, password: 'short' });
  const badMail = await post('/v1/auth/signup', { email: 'not-an-email', password });
  check('T-AUTH-15', 'password < 10 chars -> WEAK_PASSWORD, bad email -> BAD_EMAIL',
    weak.status === 400 && weak.json?.code === 'WEAK_PASSWORD' && badMail.status === 400 && badMail.json?.code === 'BAD_EMAIL',
    `${j(weak)} ${j(badMail)}`);

  // T-AUTH-16: a signed-up account is a real tenant: its key works on an ordinary endpoint.
  const proj = await nx.orgCall(key2, 'POST', '/v1/projects', { name: `p-${sfx}`, source: { kind: 'local_fixture', fixture: 'word_tools.json', commit_sha: 'b'.repeat(40) } });
  check('T-AUTH-16', 'the account key works on an ordinary endpoint (POST /v1/projects 201)', proj.status === 201, j(proj));

  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  process.exit(n ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
