// Reusable page audit: one or more public URLs in SITES (JSON: [{"name","url"}]), 390 and 1440.
// For each site: screenshots scrolling the whole page + measured facts from the live page.
// Read-only: it loads pages, nothing is clicked, nothing is submitted, nothing is logged in, no secrets.
import { chromium } from 'playwright';
import fs from 'node:fs';

const SITES = JSON.parse(process.env.SITES || '[]');
if (!SITES.length) { console.error('SITES empty'); process.exit(1); }
fs.mkdirSync('out', { recursive: true });
const browser = await chromium.launch();
const summary = [];

const measure = () => {
  const de = document.documentElement;
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; };
  const txt = (el) => (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
  const imgs = [...document.images];
  const small = [...document.querySelectorAll('a,button,[role=button],input[type=submit]')].filter(vis).map((el) => el.getBoundingClientRect()).filter((r) => r.width < 44 || r.height < 44).length;
  const fonts = [...document.querySelectorAll('p,li,span,a,div')].filter((el) => vis(el) && txt(el).length > 3 && el.children.length === 0)
    .map((el) => parseFloat(getComputedStyle(el).fontSize)).filter((n) => n > 0);
  const heads = [...document.querySelectorAll('h1,h2,h3')].filter(vis).map((el) => `${el.tagName}:${txt(el).slice(0, 70)}`);
  const nav = performance.getEntriesByType('navigation')[0] || {};
  return {
    title: document.title,
    description: (document.querySelector('meta[name=description]') || {}).content || '',
    lang: de.lang, h1: [...document.querySelectorAll('h1')].map(txt),
    headings: heads.slice(0, 14),
    scroll_width_over: de.scrollWidth - window.innerWidth,
    height: de.scrollHeight, words: (document.body.innerText || '').trim().split(/\s+/).length,
    images: imgs.length, images_no_alt: imgs.filter((i) => !i.hasAttribute('alt')).length,
    images_broken: imgs.filter((i) => i.complete && i.naturalWidth === 0).length,
    small_tap_targets: small, small_list: [...document.querySelectorAll('a,button,[role=button],input[type=submit]')].filter(vis).map((el) => [el, el.getBoundingClientRect()]).filter(([, r]) => r.width < 44 || r.height < 44).slice(0, 80).map(([el, r]) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)}#${el.id} ${Math.round(r.width)}x${Math.round(r.height)} ${(el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 18)} | parent=${el.parentElement ? el.parentElement.className.toString().slice(0, 30) : ''}`), min_font_px: fonts.length ? Math.min(...fonts) : null,
    links: document.querySelectorAll('a[href]').length, forms: document.querySelectorAll('form').length,
    buttons: [...document.querySelectorAll('a,button')].filter(vis).map(txt).filter((t) => t && t.length < 40).slice(0, 14),
    ttfb_ms: Math.round(nav.responseStart || 0), dom_ms: Math.round(nav.domContentLoadedEventEnd || 0), load_ms: Math.round(nav.loadEventEnd || 0),
    transfer_kb: Math.round((performance.getEntriesByType('resource') || []).reduce((a, r) => a + (r.transferSize || 0), 0) / 1024),
    text: (document.body.innerText || '').slice(0, 2600),
  };
};

for (const site of SITES) {
  const dir = `out/${site.name}`; fs.mkdirSync(`${dir}/shots`, { recursive: true });
  const rec = { name: site.name, url: site.url, views: [] };
  for (const [vp, w, h] of [['m390', 390, 844], ['d1440', 1440, 900]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, userAgent: w < 500 ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' : undefined });
    const p = await ctx.newPage();
    const errs = []; const failed = [];
    p.on('pageerror', (e) => errs.push(String(e).slice(0, 140)));
    p.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 140)); });
    p.on('requestfailed', (r) => failed.push(r.url().slice(0, 110) + ' ' + (r.failure() || {}).errorText));
    const bad = [];
    p.on('response', (r) => { if (r.status() >= 400) bad.push(r.status() + ' ' + r.url().slice(0, 120)); });
    let resp = null, navErr = null;
    try { resp = await p.goto(site.url, { waitUntil: 'networkidle', timeout: 60000 }); } catch (e) { navErr = String(e).slice(0, 120); }
    await p.waitForTimeout(2500);
    let m = {}; try { m = await p.evaluate(measure); } catch (e) { m = { measure_error: String(e).slice(0, 120) }; }
    const total = m.height || h, n = Math.min(6, Math.max(1, Math.ceil(total / h)));
    const seen = [];
    for (let i = 0; i < n; i++) {
      await p.evaluate((y) => window.scrollTo(0, y), Math.round((total - h) * (n === 1 ? 0 : i / (n - 1))));
      await p.waitForTimeout(1400);
      await p.screenshot({ path: `${dir}/shots/${vp}-${i + 1}.jpg`, type: 'jpeg', quality: 60 });
      const chars = await p.evaluate(() => {
        const vh = window.innerHeight, parts = [];
        for (const el of document.querySelectorAll('h1,h2,h3,p,li,span,a,button,td,label')) {
          if (el.children.length) continue;
          const t = (el.innerText || '').trim(); if (!t) continue;
          const r = el.getBoundingClientRect();
          if (r.bottom < 0 || r.top > vh || r.height === 0) continue;
          const s = getComputedStyle(el); if (s.visibility === 'hidden' || s.display === 'none' || parseFloat(s.opacity) === 0) continue;
          parts.push(t);
        }
        return new Set(parts).size ? [...new Set(parts)].join(' ').length : 0;
      });
      seen.push(chars);
    }
    await p.evaluate(() => window.scrollTo(0, 0));
    rec.views.push({ vp, visible_text_chars: seen, empty_screens: seen.filter((c) => c < 40).length, bad_responses: bad.slice(0, 10), status: resp ? resp.status() : null, final_url: p.url(), nav_error: navErr, errors: errs.slice(0, 6), failed_requests: failed.slice(0, 6), shots: n, ...m });
    await ctx.close();
  }
  fs.writeFileSync(`${dir}/audit.json`, JSON.stringify(rec, null, 1));
  summary.push({ name: site.name, url: site.url, views: rec.views.map(({ text, headings, buttons, ...v }) => v) });
  console.log('AUDITED', site.name, JSON.stringify(summary.at(-1).views.map((v) => [v.vp, v.status, v.height, v.scroll_width_over, v.images_no_alt, v.small_tap_targets, v.min_font_px, v.load_ms])));
}
fs.writeFileSync('out/summary.json', JSON.stringify(summary, null, 1));
await browser.close();
