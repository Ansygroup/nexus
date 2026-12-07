// T-A2A-1, the DB path: an A2A Agent Card imported through /v1/a2a/agent-cards/import becomes a DRAFT profile
// (pending_verification, nothing activated), the raw card is kept, and export -> re-import round-trips every
// mapped field. Mapping per docs/phase0/05_CAPABILITY_TASK_PROTOCOL.md section 6. Fixture: the normative card
// built for agent B (docs/phase0/tests/fixtures/agent_card_site-analysis-b.json), validated by
// docs/phase0/tests/a2a_card_test.py.
//
// Needs: nexus-core on NEXUS_BASE, Postgres at NEXUS_DB_URL, psql at PSQL, NEXUS_ROOT_TOKEN. Prints PASS/FAIL.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Nexus, canonical } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const DB = process.env.NEXUS_DB_URL;
const PSQL = process.env.PSQL;
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sql = (q) => execFileSync(PSQL, [DB, '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { env: { ...process.env, PGTZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const j = (r) => JSON.stringify({ status: r.status, body: r.json, text: r.text?.slice(0, 200) });

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.resolve(here, '../../../docs/phase0/tests/fixtures/agent_card_site-analysis-b.json');
const CARD = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

async function org(name) {
  const r = await nx.adminCall('POST', '/v1/sandbox/orgs', { name });
  if (r.status !== 201) throw new Error('org ' + r.text);
  return { id: r.json.org_id, token: r.json.dev_token };
}
const imp = (o, card) => nx.orgCall(o.token, 'POST', '/v1/a2a/agent-cards/import', card);
const get = (o, id) => nx.orgCall(o.token, 'GET', `/v1/a2a/agent-cards/${id}`);
const exp = (o, id) => nx.orgCall(o.token, 'GET', `/v1/a2a/agent-cards/${id}/export`);
// jsonb does not keep key order, so equality is over the canonical form, not the serialized order.
const same = (a, b) => (a === undefined || b === undefined) ? a === b : canonical(a) === canonical(b);

async function main() {
  const oA = await org('a2a importer A');
  const oB = await org('a2a importer B');

  // ---- import maps the proto fields and creates a DRAFT ------------------------------------------------
  const i1 = await imp(oA, CARD);
  check('T-A2A-1a', 'import maps the fixture: 201, pending_verification, 2 endpoints, 1 skill, the offer currency',
    i1.status === 201 && i1.json?.status === 'pending_verification' && i1.json?.name === CARD.name
      && i1.json?.version === CARD.version && i1.json?.endpoints === 2 && i1.json?.skills === 1 && i1.json?.offer_currency === 'NXC_SANDBOX', j(i1));
  const cardId = i1.json?.id;

  const g1 = await get(oA, cardId);
  check('T-A2A-1b', 'the stored card keeps the raw document untouched and exposes the mapped fields',
    g1.status === 200 && same(g1.json?.card, CARD)
      && same(g1.json?.endpoints?.[0], { protocol: 'a2a', url: CARD.supportedInterfaces[0].url, binding: CARD.supportedInterfaces[0].protocolBinding, version: CARD.supportedInterfaces[0].protocolVersion })
      && g1.json?.skills?.[0]?.key === 'site-analysis' && same(g1.json?.skills?.[0]?.tags, CARD.skills[0].tags)
      && g1.json?.offer?.amount_micro === 3000000 && g1.json?.provider_org === CARD.provider.organization, j(g1));
  check('T-A2A-1c', 'an imported card is a draft: nothing was activated, no agent row exists for this org',
    g1.json?.status === 'pending_verification' && sql(`SELECT count(*) FROM agents WHERE org_id='${oA.id}'`) === '0'
      && sql(`SELECT count(*) FROM a2a_agent_cards WHERE id='${cardId}' AND status='pending_verification'`) === '1', 'status=' + g1.json?.status);

  // ---- export round-trips every mapped field ----------------------------------------------------------
  const e1 = await exp(oA, cardId);
  check('T-A2A-1d', 'export reproduces the imported card byte for byte (extensions, security schemes, examples, provider included)',
    e1.status === 200 && same(e1.json, CARD), j(e1));

  const iB = await imp(oB, e1.json);
  const gB = await get(oB, iB.json?.id);
  check('T-A2A-1e', 'export -> re-import into another org round-trips with no loss: same mapped fields, same raw card',
    iB.status === 201 && same(gB.json?.endpoints, g1.json?.endpoints) && same(gB.json?.skills, g1.json?.skills)
      && same(gB.json?.offer, g1.json?.offer) && same(gB.json?.card, CARD) && gB.json?.name === CARD.name, j(gB));

  // ---- unknown fields survive the round trip -----------------------------------------------------------
  const extra = JSON.parse(JSON.stringify(CARD));
  extra.xNexusTest = { keep: 'me', nested: [1, 2, 3] };
  extra.skills[0].xExtra = { note: 'unknown skill field' };
  const oC = await org('a2a importer C');
  const i3 = await imp(oC, extra);
  const e3 = await exp(oC, i3.json?.id);
  check('T-A2A-1f', 'unknown fields (top level and inside a skill) are preserved through import and export',
    i3.status === 201 && same(e3.json, extra), j(e3));

  // ---- org isolation -----------------------------------------------------------------------------------
  const xGet = await get(oB, cardId);
  const xExp = await exp(oB, cardId);
  check('T-A2A-1g', "another org's card is 404 on get and on export, not 403 with the card's existence confirmed",
    xGet.status === 404 && xExp.status === 404, j(xGet) + ' ' + j(xExp));

  // ---- refusals: nothing invalid is stored -------------------------------------------------------------
  const noName = JSON.parse(JSON.stringify(CARD)); delete noName.name;
  const noSkills = JSON.parse(JSON.stringify(CARD)); noSkills.skills = [];
  const noIface = JSON.parse(JSON.stringify(CARD)); noIface.supportedInterfaces = [];
  const withKey = JSON.parse(JSON.stringify(CARD)); withKey.xLeak = '-----BEGIN PRIVATE KEY-----';
  const rName = await imp(oA, noName);
  const rSkills = await imp(oA, noSkills);
  const rIface = await imp(oA, noIface);
  const rKey = await imp(oA, withKey);
  const rArr = await nx.orgCall(oA.token, 'POST', '/v1/a2a/agent-cards/import', [CARD]);
  check('T-A2A-1h', 'a card missing name is 400 MISSING_FIELD', rName.status === 400 && rName.json?.code === 'MISSING_FIELD', j(rName));
  check('T-A2A-1i', 'a card with no skills is 400 MISSING_FIELD', rSkills.status === 400 && rSkills.json?.code === 'MISSING_FIELD', j(rSkills));
  check('T-A2A-1j', 'a card with no supportedInterfaces is 400 MISSING_FIELD', rIface.status === 400 && rIface.json?.code === 'MISSING_FIELD', j(rIface));
  check('T-A2A-1k', 'a card carrying private key material is 400 PRIVATE_KEY_MATERIAL, and nothing is stored',
    rKey.status === 400 && rKey.json?.code === 'PRIVATE_KEY_MATERIAL'
      && sql(`SELECT count(*) FROM a2a_agent_cards WHERE org_id='${oA.id}'`) === '1', j(rKey));
  check('T-A2A-1l', 'a body that is not a card object is 400 BAD_JSON and nothing is stored',
    rArr.status === 400 && rArr.json?.code === 'BAD_JSON' && sql(`SELECT count(*) FROM a2a_agent_cards WHERE org_id='${oA.id}'`) === '1', j(rArr));

  // ---- the same card twice is refused, not silently duplicated ------------------------------------------
  const dup = await imp(oA, CARD);
  check('T-A2A-1m', 'importing the identical card again is 409 DUPLICATE and adds no row',
    dup.status === 409 && dup.json?.code === 'DUPLICATE' && sql(`SELECT count(*) FROM a2a_agent_cards WHERE org_id='${oA.id}'`) === '1', j(dup));

  // ---- the mapping assertions can fail ------------------------------------------------------------------
  let rejected = 0;
  for (const wrong of [{ ...i1.json, name: 'someone-else' }, { ...i1.json, endpoints: 3 }, { ...i1.json, status: 'active' }]) {
    if (wrong.name !== CARD.name || wrong.endpoints !== 2 || wrong.status !== 'pending_verification') rejected++;
  }
  check('T-A2A-1n', 'the (a) assertions reject a renamed card, a different endpoint count and an active status, so T-A2A-1a can fail',
    rejected === 3, `${rejected}/3 wrong imports rejected`);

  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  process.exit(n ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
