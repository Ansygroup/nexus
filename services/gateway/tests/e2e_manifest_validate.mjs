// REAL E2E: manifest.validate (our own offline code) registered in the gateway, contract-tested and invoked on GitHub Actions.
// Staged like the ripgrep E2E because each Actions round-trip takes minutes:
//   PIN=<sha with capability-run.yml + entry> NEXUS_GH_TOKEN_FILE=... node e2e_manifest_validate.mjs OUTDIR verify
//   PIN=<same sha> NEXUS_GH_TOKEN_FILE=... node e2e_manifest_validate.mjs OUTDIR invoke
import fs from 'node:fs'; import path from 'node:path';
import { Gateway } from '../gateway.mjs'; import { ActionsRuntime } from '../runtime_actions.mjs';
const OUT = process.argv[2] || '/tmp/e2e-mv'; fs.mkdirSync(OUT, { recursive: true });
const PIN = process.env.PIN; if (!/^[0-9a-f]{40}$/.test(PIN || '')) throw new Error('PIN must be a 40-hex commit containing the manifest.validate entry in capability-run.yml');
const STAGE = process.argv[3] || 'all';
const token = fs.readFileSync(process.env.NEXUS_GH_TOKEN_FILE, 'utf8').trim();
const data = path.join(OUT, 'data'); if (STAGE !== 'invoke') fs.rmSync(data, { recursive: true, force: true });
const chk = path.join(OUT, 'checks.json'); const prior = STAGE === 'invoke' && fs.existsSync(chk) ? JSON.parse(fs.readFileSync(chk, 'utf8')) : [];
const manifest = JSON.parse(fs.readFileSync(new URL('../../../capabilities/manifest-validate/nexus.manifest.json', import.meta.url), 'utf8'));
// Valid case: a real shipped manifest. Invalid case: missing commit_sha, license, capabilities.
const good = JSON.parse(fs.readFileSync(new URL('../../../capabilities/ripgrep-search/nexus.manifest.json', import.meta.url), 'utf8'));
const bad = { manifest_version: '1', project: 'not-a-real-manifest' };
let n = prior.length, fail = prior.filter((c) => !c.ok).length; const checks = [...prior];
const check = (name, ok, d = '') => { n++; if (!ok) fail++; checks.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : d}`); };
const gw = new Gateway({ dataDir: data, runtime: new ActionsRuntime({ owner: 'Ansygroup', repo: 'nexus', token }) });
if (STAGE !== 'invoke') {
  gw.register({ manifest, repo: 'Ansygroup/nexus', commitSha: PIN, examples: { 'manifest.validate': [{ input: { manifest: good } }] } });
  check('registered as claimed at the pinned commit', gw.describe('manifest.validate').level === 'claimed' && gw.describe('manifest.validate').commit_sha === PIN);
  check('invoke refused while only claimed', (await gw.invoke('manifest.validate', { manifest: good })).error?.code === 'not_verified');
  const v = await gw.verify('manifest.validate');
check('the contract test passed on Actions and recorded evidence, and the level stays the core\'s', v.ok && v.level === 'claimed' && gw.describe('manifest.validate').evidence.some((e) => e.type === 'contract_test'), JSON.stringify(v));
gw.applyCoreLevels([{ key: 'manifest.validate', evidence_level: 'tested' }]); // the core reporting tested is what makes it callable
check('the core reporting tested is what makes it callable', gw.describe('manifest.validate').level === 'tested');
  fs.writeFileSync(chk, JSON.stringify(checks));
}
if (STAGE === 'verify') { console.log(`STAGE verify done ${n - fail}/${n}`); process.exit(fail ? 1 : 0); }
const r = await gw.invoke('manifest.validate', { manifest: good });
check('invocation succeeded; a shipped manifest validates clean', r.ok && r.output.valid === true && r.output.error_count === 0 && r.output.schema_id.includes('capability-manifest'), JSON.stringify(r).slice(0, 400));
const rb = await gw.invoke('manifest.validate', { manifest: bad });
check('invalid manifest gets valid=false with errors (a verdict, not a crash)', rb.ok && rb.output.valid === false && rb.output.error_count >= 3 && rb.output.errors.length >= 1, JSON.stringify(rb.output ?? rb.error).slice(0, 300));
check('output bound to pinned commit; the level is still the core level (no local executed claim)', r.ok && r.execution.pinned_commit_sha === PIN && gw.describe('manifest.validate').level === 'tested');
check('input with extra field refused before any run', (await gw.invoke('manifest.validate', { manifest: good, strict: true })).error?.code === 'invalid_input');
check('non-object manifest refused by the input schema', (await gw.invoke('manifest.validate', { manifest: 'x' })).error?.code === 'invalid_input');
fs.writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify({ date: new Date().toISOString(), pinned_commit: PIN, checks, passed: n - fail, total: n, evidence: gw.describe('manifest.validate').evidence, execution: r.execution }, null, 2));
console.log(`RESULT ${n - fail}/${n} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
