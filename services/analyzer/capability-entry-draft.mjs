#!/usr/bin/env node
// Capability entrypoint for manifest.draft. Contract: node capability-entry-draft.mjs INPUT.json OUTPUT.json
// INPUT: {"repo":"owner/name","ref":"<40-hex commit>"}  (ref is required so the draft is bound to an exact commit)
// Static analysis only; drafts are always unverified and never get a trust level above claimed.
import fs from 'node:fs';
import { analyze } from './analyze.mjs';
import { draftManifest } from './manifest.mjs';
const [inp, outp] = process.argv.slice(2);
if (!inp || !outp) { console.error('usage: capability-entry-draft.mjs INPUT.json OUTPUT.json'); process.exit(2); }
const input = JSON.parse(fs.readFileSync(inp, 'utf8'));
if (typeof input.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(input.repo)) { console.error('input.repo must be owner/name'); process.exit(3); }
if (typeof input.ref !== 'string' || !/^[0-9a-f]{40}$/.test(input.ref)) { console.error('input.ref must be a 40-hex commit sha'); process.exit(3); }
const r = await analyze(input.repo, input.ref);
const d = draftManifest(r);
const caps = d.manifest ? d.manifest.capabilities : [];
const out = {
  repo: r.project.full_name, commit_sha: r.project.commit_sha, wrappable: !!d.manifest, wrapper_kind: r.wrapper_suggestion.kind,
  reason: d.reason || '', draft_capability_keys: caps.map((c) => c.key),
  max_network: caps.every((c) => c.permissions.network === 'none') ? 'none' : 'other', secrets_requested: caps.reduce((n, c) => n + c.permissions.secrets.length, 0),
  trust_level: 'claimed', unverified: true, code_executed: r.safety.code_executed,
};
if (out.commit_sha !== input.ref) { console.error('analyzed commit does not match requested ref'); process.exit(5); }
fs.writeFileSync(outp, JSON.stringify(out, null, 2));
