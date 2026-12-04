// Selection score (design note in the PR): selection score 0..100 from fields NEXUS already holds. Pure function, no I/O, computed at
// read time and never stored, so a new commit or a new signed run changes it. Every component is returned beside the
// total; a weak score warns, it never refuses (the evidence level is a warning, not a gate).
const RUN = { executed: 45, tested: 25, detected: 10, claimed: 0 };
const PERMISSIVE = ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MPL-2.0'];
export function score(f, now = new Date()) {
  const run = RUN[f.evidence] ?? 0;
  let fresh = 0, age_days = null;
  if (f.commit_date) {
    age_days = Math.floor((now - new Date(f.commit_date)) / 86400000);
    fresh = age_days < 90 ? 25 : age_days <= 365 ? 15 : age_days <= 1095 ? 5 : 0;
  }
  const stars = Math.min(15, Math.round(5 * Math.log10(1 + Math.max(0, f.stars || 0))));
  const lic = PERMISSIVE.includes(f.license) ? 10 : f.license && f.license !== 'UNKNOWN' && !/GPL|SSPL/.test(f.license) ? 7 : /GPL|SSPL/.test(f.license || '') ? 5 : 0;
  const wrap = f.wrappable ? 5 : 0;
  const total = run + fresh + stars + lic + wrap;
  const warnings = [];
  if (f.archived) warnings.push('archived');
  if (!f.commit_date) warnings.push('commit_date_unknown');
  if (age_days !== null && age_days > 365) warnings.push('stale_over_1y');
  if (run < 25) warnings.push('no_passing_run');
  if (!PERMISSIVE.includes(f.license)) warnings.push('license_not_permissive');
  if (total < 30) warnings.push('weak');
  return { total: f.archived ? Math.min(total, 29) : total, components: { run, fresh, stars, license: lic, wrappable: wrap }, age_days, warnings };
}
