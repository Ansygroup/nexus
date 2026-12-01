#!/usr/bin/env node
// NEXUS analyzer CLI: one command from a GitHub repo reference to report + wrapper suggestion + draft manifest.
// Static only (HTTPS GETs to GitHub, parsing in memory). Public repos only. Writes JSON, never project code.
// Usage: node cli.mjs owner/repo [ref] [--out DIR]     (prints a short summary; full JSON goes to DIR if given)
import fs from 'node:fs';
import path from 'node:path';
import { analyze } from './analyze.mjs';
import { draftManifest } from './manifest.mjs';

const args = process.argv.slice(2);
const oi = args.indexOf('--out'); const out = oi >= 0 ? args.splice(oi, 2)[1] : null;
const [fn, ref] = args;
if (!fn || !/^[\w.-]+\/[\w.-]+$/.test(fn)) { console.error('usage: cli.mjs owner/repo [ref] [--out DIR]'); process.exit(2); }
try {
  const r = await analyze(fn, ref);
  const d = draftManifest(r);
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    const base = fn.replace('/', '_');
    fs.writeFileSync(path.join(out, base + '.report.json'), JSON.stringify(r, null, 2));
    fs.writeFileSync(path.join(out, base + '.draft.json'), JSON.stringify(d, null, 2));
  }
  console.log(JSON.stringify({
    project: r.project.full_name, commit: r.project.commit_sha, stars: r.project.stars,
    capabilities: r.capabilities.map((c) => c.kind), wrapper: r.wrapper_suggestion,
    draft_manifest: d.manifest ? { capabilities: d.manifest.capabilities.map((c) => c.key), license: d.manifest.license } : { none: d.reason },
    trust: r.trust_summary, code_executed: r.safety.code_executed,
  }, null, 2));
} catch (e) { console.error('ERROR', e.message); process.exit(1); }
