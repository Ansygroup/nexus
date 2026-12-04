// Rate-limit E2E (ADR-038): the endpoints that have no caller yet are the ones that were unlimited.
// Two modes, because the interesting difference is whether a forwarded header is trusted:
//   MODE=proxy     server started with NEXUS_TRUST_PROXY=1 and small limits -> X-Forwarded-For is honoured,
//                  so a rotating address still hits the per-account counter (the limit that matters).
//   MODE=no_proxy  same small limits, no trust flag -> the same rotating header must NOT escape the per-IP
//                  limit. This is the negative control: a limiter that trusts a header unconditionally can
//                  be turned off by the caller.
// Needs: nexus-core on NEXUS_BASE. Prints PASS/FAIL + RESULT.
import crypto from 'node:crypto';
import { Nexus } from './nexus_client.mjs';

const BASE = process.env.NEXUS_BASE || 'http://127.0.0.1:18080';
const MODE = process.env.MODE || 'proxy';
const nx = new Nexus(BASE, process.env.NEXUS_ROOT_TOKEN);
const results = [];
const check = (id, name, ok, detail = '') => { results.push({ id, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${ok ? '' : '  -> ' + String(detail).slice(0, 400)}`); };
const sfx = crypto.randomBytes(4).toString('hex');
const j = (r) => JSON.stringify(r.json ?? r.text).slice(0, 300);
const password = 'correct horse battery staple';
const post = (path, obj, xff) => nx.raw('POST', path, { body: JSON.stringify(obj), headers: xff ? { 'x-forwarded-for': xff } : {} });

async function main() {
  // Limits this suite expects (set in ci.yml): signup 3/h, login 5/15m per IP, login 3/15m per account.
  const ip = `198.51.100.${1 + Math.floor(Math.random() * 200)}`;

  if (MODE === 'proxy') {
    // T-RL-1: the 4th signup from one address is refused, and says when to come back.
    const codes = [];
    for (let i = 0; i < 4; i++) {
      const r = await post('/v1/auth/signup', { email: `rl-${i}-${sfx}@example.test`, password }, ip);
      codes.push(r.status);
      if (i === 3) {
        check('T-RL-1', 'signup: 3 allowed, the 4th is 429 RATE_LIMITED with Retry-After',
          r.status === 429 && r.json?.code === 'RATE_LIMITED' && Number(r.headers.get('retry-after')) > 0 && codes.slice(0, 3).every((c) => c === 201),
          `${codes.join(',')} ${j(r)} retry=${r.headers.get('retry-after')}`);
      }
    }

    // T-RL-2: the account counter is what stops a rotating address. Three attempts on one email from three
    // different addresses: the 4th, from a fourth address, is still refused.
    const victim = `victim-${sfx}@example.test`;
    const v = await post('/v1/auth/signup', { email: victim, password }, `203.0.113.${1}`);
    const attempts = [];
    for (let i = 2; i <= 5; i++) {
      const r = await post('/v1/auth/login', { email: victim, password: 'wrong password here' }, `203.0.113.${i}`);
      attempts.push(r.status);
    }
    check('T-RL-2', 'login: rotating X-Forwarded-For still hits the per-account limit (3 fails, then 429)',
      v.status === 201 && attempts[0] === 401 && attempts[1] === 401 && attempts[2] === 401 && attempts[3] === 429,
      `${j(v)} attempts=${attempts.join(',')}`);

    // T-RL-3: a successful login clears that account's counter - a person who mistyped is not punished later.
    const ok = await post('/v1/auth/login', { email: victim, password }, `203.0.113.9`);
    check('T-RL-3', 'the 429 above is not a lockout: the right password from a new address still logs in',
      ok.status === 201 && typeof ok.json?.api_key === 'string', j(ok));
    const after = await post('/v1/auth/login', { email: victim, password: 'wrong password here' }, `203.0.113.10`);
    check('T-RL-4', 'and the counter was cleared by that success (next wrong attempt is 401, not 429)',
      after.status === 401, j(after));

    // T-RL-5: the per-IP login limit exists independently of the account counter.
    const ipCodes = [];
    for (let i = 0; i < 6; i++) {
      const r = await post('/v1/auth/login', { email: `nobody-${i}-${sfx}@example.test`, password }, `192.0.2.${7}`);
      ipCodes.push(r.status);
    }
    check('T-RL-5', 'login: 5 attempts from one address allowed, the 6th is 429',
      ipCodes.slice(0, 5).every((c) => c === 401) && ipCodes[5] === 429, ipCodes.join(','));
  } else {
    // T-RL-6: the negative control. Same rotating header, no trust flag: every request counts as the one
    // socket it came from, so the header cannot buy a fresh allowance.
    const codes = [];
    for (let i = 0; i < 4; i++) {
      const r = await post('/v1/auth/signup', { email: `np-${i}-${sfx}@example.test`, password }, `198.18.${i}.5`);
      codes.push(r.status);
    }
    check('T-RL-6', 'X-Forwarded-For is ignored without NEXUS_TRUST_PROXY: 4 different headers, still 429 on the 4th',
      codes.slice(0, 3).every((c) => c === 201) && codes[3] === 429, codes.join(','));
  }

  const n = results.filter((x) => !x.ok).length;
  console.log(`RESULT ${results.length - n}/${results.length} passed, ${n} failed`);
  process.exit(n ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
