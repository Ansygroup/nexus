#!/usr/bin/env node
// Capability entrypoint for deps.audit. Contract: node capability-entry-deps.mjs INPUT.json OUTPUT.json
// INPUT: {"repo":"owner/name","ref"?:"branch|tag|sha"}   OUTPUT: dependency inventory (see capability manifest).
// Static analysis only: read-only HTTPS GETs to GitHub at one pinned commit, manifest files parsed in memory.
// No project code is cloned, installed or executed. Network: api.github.com + raw.githubusercontent.com only.
import fs from 'node:fs';
import { api, file, parseDeps } from './analyze.mjs';
const [inp, outp] = process.argv.slice(2);
if (!inp || !outp) { console.error('usage: capability-entry-deps.mjs INPUT.json OUTPUT.json'); process.exit(2); }
const input = JSON.parse(fs.readFileSync(inp, 'utf8'));
if (typeof input.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(input.repo)) { console.error('input.repo must be owner/name'); process.exit(3); }
const DEP_MANIFEST = /(^|\/)(package\.json|pyproject\.toml|requirements[^/]*\.txt|Cargo\.toml|go\.mod)$/i;
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Pipfile\.lock)$/i;
const MAX_MANIFESTS = 40;
const [owner, repo] = input.repo.split('/');
const meta = await api(`/repos/${owner}/${repo}`);
if (meta.private) { console.error('private repository refused'); process.exit(4); }
const branch = input.ref || meta.default_branch;
const c = await api(`/repos/${owner}/${repo}/commits/${encodeURIComponent(branch)}`);
const sha = c.sha; // pinned: every file below is read at this commit only
const tr = await api(`/repos/${owner}/${repo}/git/trees/${c.commit.tree.sha}?recursive=1`);
const tree = tr.tree.filter((t) => t.type === 'blob');
const manifests = tree.filter((t) => DEP_MANIFEST.test(t.path) && t.path.split('/').length <= 5).slice(0, MAX_MANIFESTS);
const lockfiles = tree.filter((t) => LOCKFILE.test(t.path)).map((t) => t.path).sort();
const deps = [];
for (const t of manifests) { const x = await file(owner, repo, sha, t.path); if (x != null) deps.push(...parseDeps(t.path, x)); }
const seen = new Set(); const uniq = [];
for (const d of deps) { const k = d.ecosystem + '|' + d.name + '|' + d.source; if (!seen.has(k)) { seen.add(k); uniq.push(d); } }
uniq.sort((a, b) => (a.ecosystem + a.name + a.source).localeCompare(b.ecosystem + b.name + b.source));
const LOCK_BY_ECO = { npm: /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/i, pypi: /(^|\/)(poetry\.lock|uv\.lock|Pipfile\.lock)$/i, crates: /(^|\/)Cargo\.lock$/i, go: /(^|\/)go\.sum$/i };
const byEco = new Map();
for (const d of uniq) { const e = byEco.get(d.ecosystem) || { kind: d.ecosystem, manifests: new Set(), dependency_count: 0 }; e.manifests.add(d.source); e.dependency_count++; byEco.set(d.ecosystem, e); }
const ecosystems = [...byEco.values()].sort((a, b) => a.kind.localeCompare(b.kind)).map((e) => {
  const dirs = [...e.manifests].map((m) => m.split('/').slice(0, -1).join('/'));
  const lock = lockfiles.find((l) => LOCK_BY_ECO[e.kind]?.test(l) && dirs.some((d) => l.startsWith(d ? d + '/' : ''))) || null;
  const row = { kind: e.kind, manifests: [...e.manifests].sort(), dependency_count: e.dependency_count };
  if (lock) row.lockfile = lock; // optional in the output schema: omitted, never null
  return row;
});
const out = {
  repo: input.repo, commit_sha: sha,
  ecosystems,
  dependencies: uniq.slice(0, 300),
  total_dependencies: uniq.length,
  lockfiles_present: lockfiles,
  code_executed: false,
};
fs.writeFileSync(outp, JSON.stringify(out, null, 2));
