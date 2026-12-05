#!/usr/bin/env node
// Capability entrypoint for repo.analyze. Contract: node capability-entry.mjs INPUT.json OUTPUT.json
// INPUT: {"repo":"owner/name","ref"?:"branch|tag|sha"}   OUTPUT: summary object (see capability manifest).
// Static analysis only: HTTPS GETs to GitHub, no project code is cloned, installed or executed.
import fs from 'node:fs';
import { analyze } from './analyze.mjs';
import { draftManifest } from './manifest.mjs';
import { score } from './score.mjs';
const [inp, outp] = process.argv.slice(2);
if (!inp || !outp) { console.error('usage: capability-entry.mjs INPUT.json OUTPUT.json'); process.exit(2); }
const input = JSON.parse(fs.readFileSync(inp, 'utf8'));
if (typeof input.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(input.repo)) { console.error('input.repo must be owner/name'); process.exit(3); }
const r = await analyze(input.repo, input.ref);
const d = draftManifest(r);
const out = {
  repo: r.project.full_name, commit_sha: r.project.commit_sha, stars: r.project.stars,
  capability_kinds: [...new Set(r.capabilities.map((c) => c.kind))],
  wrapper_kind: r.wrapper_suggestion.kind,
  draft_manifest_capabilities: d.manifest ? d.manifest.capabilities.map((c) => c.key) : [],
  license: r.license.spdx_id || 'UNKNOWN',
  trust: { claimed: r.trust_summary.claimed, detected: r.trust_summary.detected, tested: 0, executed: 0 },
  code_executed: r.safety.code_executed,
  commit_date: r.project.commit_date, archived: r.project.archived,
};
// evidence is the highest trust level proven by a signed run; the analyzer alone proves 'detected' at most
out.score = score({ ...out, evidence: 'detected', wrappable: r.wrapper_suggestion.kind !== 'not_wrappable' });
fs.writeFileSync(outp, JSON.stringify(out, null, 2));
