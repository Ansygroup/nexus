// Offline: rebuild results/drafts/*.draft.json from the stored dogfood reports (no network, nothing executed).
import fs from 'node:fs'; import path from 'node:path';
import { draftManifest } from './manifest.mjs';
const H = path.dirname(new URL(import.meta.url).pathname); const R = path.join(H, 'results/dogfood-2026-12-01-v03c'); const D = path.join(H, 'results/drafts');
let n = 0;
for (const f of fs.readdirSync(D).filter((x) => x.endsWith('.draft.json'))) {
  const rf = path.join(R, f.replace('.draft.json', '.json')); if (!fs.existsSync(rf)) { console.log('NO REPORT', f); continue; }
  fs.writeFileSync(path.join(D, f), JSON.stringify(draftManifest(JSON.parse(fs.readFileSync(rf, 'utf8'))), null, 2)); n++;
}
console.log('regenerated', n);
