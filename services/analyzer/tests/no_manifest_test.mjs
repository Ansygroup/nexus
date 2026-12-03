// ADR-023 addendum: a "nothing callable" verdict must be a MARKED outcome (no_manifest: true), never an
// empty draft the dispatch workflow cannot tell apart from an analyzer crash. Offline, static only:
// draftManifest reads a report object and runs nothing.
import { draftManifest } from '../manifest.mjs';
let n = 0, f = 0; const t = (name, ok) => { n++; if (!ok) f++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); };
const SHA = 'b'.repeat(40);
const report = (sug) => ({
  project: { full_name: 'o/proj', commit_sha: SHA }, report_version: '1', license: { spdx_id: 'MIT' },
  wrapper_suggestion: sug, capabilities: [{ kind: 'cli' }], ci_commands: [],
});
const cases = [
  ['not_wrappable', { kind: 'not_wrappable', reasons: ['GUI toolkit dependency'] }, /^not_wrappable: GUI toolkit dependency$/],
  ['skill_only', { kind: 'skill_only' }, /^skill_only: /],
  ['none', { kind: 'none' }, /^no wrappable entry point detected$/],
];
for (const [name, sug, re] of cases) {
  const d = draftManifest(report(sug));
  t(`${name}: no manifest`, d.manifest === null);
  t(`${name}: marked no_manifest`, d.no_manifest === true);
  t(`${name}: reason kept for the daily list`, re.test(String(d.reason)));
}
// A real draft must NOT carry the marker: the workflow would report a verdict instead of the card.
const ok = draftManifest(report({ kind: 'cli_harness' }));
t('wrappable draft has no no_manifest marker', ok.no_manifest === undefined && ok.manifest !== null);
t('wrappable draft still lists capabilities', (ok.manifest?.capabilities || []).length > 0);
console.log(`RESULT ${n - f}/${n} passed, ${f} failed`);
process.exit(f ? 1 : 0);
