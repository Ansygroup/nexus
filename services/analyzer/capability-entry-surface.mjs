#!/usr/bin/env node
// Capability entrypoint for api.surface. Contract: node capability-entry-surface.mjs INPUT.json OUTPUT.json
// INPUT: {"repo":"owner/name","ref"?:"branch|tag|sha"}   OUTPUT: invocation surface (see capability manifest).
// Static analysis only: HTTPS GETs to GitHub, no project code is cloned, installed or executed.
import fs from 'node:fs';
import { analyze } from './analyze.mjs';
const [inp, outp] = process.argv.slice(2);
if (!inp || !outp) { console.error('usage: capability-entry-surface.mjs INPUT.json OUTPUT.json'); process.exit(2); }
const input = JSON.parse(fs.readFileSync(inp, 'utf8'));
if (typeof input.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(input.repo)) { console.error('input.repo must be owner/name'); process.exit(3); }
const r = await analyze(input.repo, input.ref);
const out = {
  repo: r.project.full_name, commit_sha: r.project.commit_sha,
  entry_points: r.entry_points,
  http_routes: r.http_routes,
  lockfiles: r.lockfiles,
  wrapper_kind: r.wrapper_suggestion.kind,
  code_executed: false,
};
fs.writeFileSync(outp, JSON.stringify(out, null, 2));
