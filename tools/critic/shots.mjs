// Screenshots of ONE public page at 390 and 1440, scrolling through it. Public URL only, nothing logged in, no secrets.
import { chromium } from 'playwright';
import fs from 'node:fs';
const url = process.env.URL; fs.mkdirSync('out/shots', { recursive: true });
const b = await chromium.launch();
const meta = [];
for (const [name, w, h] of [['m390', 390, 844], ['d1440', 1440, 900]]) {
  const ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(String(e).slice(0, 160))); p.on('requestfailed', (r) => errs.push('reqfail ' + r.url().slice(0, 100)));
  const resp = await p.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
  await p.waitForTimeout(2500);
  const total = await p.evaluate(() => document.documentElement.scrollHeight);
  const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  const title = await p.title();
  const text = await p.evaluate(() => document.body.innerText.slice(0, 3500));
  const n = Math.min(5, Math.max(1, Math.ceil(total / h)));
  for (let i = 0; i < n; i++) {
    await p.evaluate((y) => window.scrollTo(0, y), Math.round((total - h) * (n === 1 ? 0 : i / (n - 1))));
    await p.waitForTimeout(1500);
    await p.screenshot({ path: `out/shots/${name}-${i + 1}.jpg`, type: 'jpeg', quality: 55 });
  }
  meta.push({ name, status: resp.status(), title, total_height: total, horizontal_overflow_px: overflow, shots: n, errors: errs.slice(0, 8), text });
  await ctx.close();
}
await b.close();
fs.writeFileSync('out/meta.json', JSON.stringify(meta, null, 1));
console.log(JSON.stringify(meta.map(({ text, ...r }) => r)));
