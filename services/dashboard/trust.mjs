// NEXUS trust page (ADR-051): one page per job, answering "what did you do with my task, and what backs it".
//
// The state is computed HERE, on the server, from the stored job record and nothing else. The browser gets
// finished HTML with no script, so the page reads the same with JavaScript off and a screenshot of it is the
// verdict, not a rendering of one. A verdict the frontend could compute is a verdict the frontend could get
// wrong on its own.
//
// Three states, and only three:
//   real      the stored record carries everything that makes the result evidence of real work
//   unproven  it does not, and the page names every missing piece instead of rounding up to "real"
//   failed    the execution ended without a result
//
// What is deliberately NOT on this page: the job id as text, the execution id, the provider execution id, the
// capability id, the adapter name and the routing profile (source, score, matched terms). Those are wiring, and
// they belong to the ops views. A reader here needs the work, the evidence and the state. The pinned commit is
// kept: it is a public git sha and it is the one thing that lets someone else find the code that ran.

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

// The capability evidence ladder, lowest first. A result may only be called real at `executed` or above:
// `claimed` means the capability was registered, not that it ever ran.
const LADDER = ['claimed', 'executed', 'tested'];

const CHIP = {
  real: { cls: 'real', label: 'حقيقي', en: 'real' },
  unproven: { cls: 'unproven', label: 'غير مثبت', en: 'unproven' },
  failed: { cls: 'failed', label: 'فشل', en: 'failed' },
};

/**
 * The verdict, from stored fields only. Every `real` requirement is a separate line so a failure names the
 * field that is missing rather than saying "not proven" and leaving the reader to guess.
 * Returns { state, reasons[] }; reasons is empty only when state is 'real'.
 */
export function truthOf(job) {
  const j = job || {};
  const status = String(j.status || '');

  if (status === 'failed' || status === 'cancelled') {
    const code = j.error && j.error.code ? String(j.error.code) : 'EXECUTION_FAILED';
    const message = j.error && j.error.message ? String(j.error.message) : 'التنفيذ خلص من غير نتيجة.';
    return { state: 'failed', reasons: [`${code}: ${message}`] };
  }
  if (status !== 'succeeded') {
    return {
      state: 'unproven',
      reasons: [`الحالة "${status || 'مش معروفة'}" — لسه مفيش نتيجة خلصت تتثبت.`],
    };
  }

  const reasons = [];
  if (j.result === null || typeof j.result !== 'object') {
    reasons.push('مفيش نتيجة متخزنة على الجوب، فمفيش حاجة أعرضها كدليل.');
  }
  if (!j.execution_id) {
    reasons.push('مفيش تنفيذ متسجل على الجوب، فمفيش أثر أرجع له.');
  }
  if (j.runtime === 'mock') {
    reasons.push('النتيجة جاية من الـmock runtime: ده يثبت المسار (مهمة → توجيه → تنفيذ → نتيجة متخزنة)، ومش يثبت إن القدرة عملت شغل حقيقي.');
  } else if (!j.runtime) {
    reasons.push('الجوب مش مسجل عليه runtime، فمش معروف التنفيذ جاي منين.');
  }
  const trust = j.capability ? j.capability.trust : null;
  const rank = LADDER.indexOf(String(trust));
  if (rank < 1) {
    reasons.push(`مستوى دليل القدرة "${trust || 'مفيش'}": لازم executed أو tested قبل ما النتيجة تتعد دليل.`);
  }
  if (!(j.capability && j.capability.commit_sha)) {
    reasons.push('القدرة مش مثبتة على كوميت (مفيش commit pin)، فمش معروف أنهي كود اشتغل.');
  }
  if (j.routing && j.routing.locally_proved === true) {
    reasons.push('الإثبات اتعمل على جهاز محلي، مش من الـCI.');
  }
  for (const w of Array.isArray(j.warnings) ? j.warnings : []) {
    if (w) reasons.push(String(w));
  }

  const unique = [...new Set(reasons)];
  return unique.length ? { state: 'unproven', reasons: unique } : { state: 'real', reasons: [] };
}

// Timestamps and the pinned sha are left-to-right tokens: in an RTL line the surrounding punctuation lands on
// the wrong side of them without their own direction.
const ltr = (s) => `<span dir="ltr">${esc(s)}</span>`;
const when = (iso) => (iso ? ltr(String(iso)) : '—');

function duration(job) {
  const a = Date.parse(job.created_at || '');
  const b = Date.parse(job.finished_at || '');
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return '—';
  const ms = b - a;
  return ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)} ث` : `${ms} مللي`;
}

const CSS = `
  :root { color-scheme: dark;
    --bg: #0b0d10; --panel: #12161b; --line: #222a33; --ink: #e6edf3; --dim: #8b98a5;
    --ok: #3fb950; --bad: #f85149; --wait: #d29922; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink);
    font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif; }
  header { padding: 22px 20px 14px; border-bottom: 1px solid var(--line); display: flex; flex-wrap: wrap;
    align-items: baseline; gap: 10px; }
  h1 { font-size: 19px; margin: 0; letter-spacing: -0.01em; }
  .sub { color: var(--dim); font-size: 13px; }
  nav { margin-left: auto; font-size: 13px; color: var(--dim); }
  nav a { color: #58a6ff; text-decoration: none; }
  main { padding: 18px 20px 40px; max-width: 980px; margin: 0 auto; }
  .job { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 16px 18px; }
  .top { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  .chip { font-size: 13px; font-weight: 700; padding: 3px 12px; border-radius: 999px; border: 1px solid; }
  .chip.real { color: var(--ok); border-color: var(--ok); background: #3fb9501a; }
  .chip.unproven { color: var(--wait); border-color: var(--wait); background: #d299221a; }
  .chip.failed { color: var(--bad); border-color: var(--bad); background: #f851491a; }
  .chip small { font-weight: 500; opacity: 0.75; }
  .key { font-weight: 600; font-size: 15px; }
  .ver { color: var(--dim); font-size: 13px; }
  .goal { margin: 10px 0 0; font-size: 15.5px; }
  .goal span { color: var(--dim); font-size: 12.5px; display: block; }
  h2 { font-size: 12.5px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--dim);
    font-weight: 600; margin: 22px 0 8px; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 18px; margin: 0; font-size: 14px; }
  dt { color: var(--dim); }
  dd { margin: 0; }
  ul.why { margin: 6px 0 0; padding-inline-start: 20px; }
  ul.why li { margin: 4px 0; font-size: 14px; }
  .lead { margin: 0; font-size: 14px; }
  .ok { color: var(--ok); }
  /* JSON is code: it reads left to right even when the page does not. Without this the braces and commas
     come out mirrored, which is exactly the kind of quiet wrongness a trust page cannot afford. */
  pre { margin: 8px 0 0; padding: 10px 12px; background: #0b0f14; border: 1px solid var(--line);
    border-radius: 8px; font-size: 12.5px; overflow-x: auto; direction: ltr; text-align: left; }
  /* A timestamp or a sha broken across two lines reads as two values. Keep ltr tokens whole. */
  [dir="ltr"] { white-space: nowrap; }
  .foot { margin-top: 18px; color: var(--dim); font-size: 12.5px; border-top: 1px solid var(--line); padding-top: 10px; }
  @media (max-width: 720px) {
    header { padding: 16px 14px 12px; } main { padding: 14px; }
    nav { margin-left: 0; } dl { grid-template-columns: 1fr; gap: 2px 0; }
    dt { margin-top: 8px; } .job { padding: 14px; }
  }
`;

function shell(title, inner) {
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head>
<body>
<header>
  <h1>NEXUS · دليل الشغل</h1>
  <span class="sub">إيه اللي اتعمل، وإيه الدليل عليه</span>
  <nav><a href="/">المهام</a> · <a href="/jobs">الجوبز</a> · <a href="/projects">المشاريع</a></nav>
</header>
<main>
${inner}
</main>
</body>
</html>
`;
}

function reasonsBlock(verdict) {
  if (verdict.state === 'real') {
    return '<p class="lead ok">النتيجة دي جاية من تنفيذ حقيقي، والسجل فيه كل اللي يخليها دليل: تنفيذ متسجل، وقدرة عند مستوى executed أو أعلى، ومثبتة على كوميت.</p>';
  }
  const head = verdict.state === 'failed'
    ? '<p class="lead">التنفيذ فشل، والخطأ المتخزن هو:</p>'
    : '<p class="lead">النتيجة مش مثبتة، والناقص بالظبط:</p>';
  return `${head}\n      <ul class="why">${verdict.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>`;
}

/** The page for one stored job record. */
export function renderJobPage(job, verdict = truthOf(job)) {
  const j = job || {};
  const chip = CHIP[verdict.state] || CHIP.unproven;
  const cap = j.capability || {};
  const pin = cap.commit_sha ? String(cap.commit_sha).slice(0, 7) : '—';
  const version = cap.version ? ` · v${esc(cap.version)}` : '';
  const resultJson = j.result && typeof j.result === 'object' ? JSON.stringify(j.result, null, 2) : null;

  const inner = `<article class="job">
      <div class="top">
        <span class="chip ${chip.cls}">${chip.label} <small>${chip.en}</small></span>
        <span class="key">${esc(cap.key || 'قدرة مش معروفة')}</span>
        <span class="ver">${version.replace(' · ', '')}</span>
      </div>
      ${j.goal ? `<p class="goal">${esc(j.goal)}<span>المهمة اللي اتبعتت</span></p>` : ''}

      <h2>اللي اتعمل</h2>
      <dl>
        <dt>القدرة</dt><dd>${esc(cap.key || '—')}</dd>
        <dt>الكوميت المثبت</dt><dd>${pin === '—' ? '—' : `<code dir="ltr">${esc(pin)}</code>`}</dd>
        <dt>مستوى الدليل</dt><dd>${esc(cap.trust || '—')}</dd>
        <dt>بدأ</dt><dd>${when(j.created_at)}</dd>
        <dt>خلص</dt><dd>${when(j.finished_at)}</dd>
        <dt>المدة</dt><dd>${duration(j)}</dd>
      </dl>

      <h2>الدليل</h2>
      ${reasonsBlock(verdict)}
      ${resultJson ? `<pre>${esc(resultJson)}</pre>` : ''}

      <p class="foot">الحالة دي محسوبة على السيرفر من السجل المتخزن، والمتصفح مش بيحسب حاجة · آخر قراءة للسجل: ${when(new Date().toISOString())}</p>
    </article>`;

  return shell(`${cap.key || 'جوب'} · دليل الشغل`, inner);
}

/** A page that says why there is nothing to show. Never a blank page that could pass for "fine". */
export function renderNoJob(title, detail) {
  const inner = `<article class="job">
      <div class="top"><span class="chip failed">${esc(title)}</span></div>
      <p class="lead" style="margin-top:12px">${esc(detail)}</p>
      <p class="foot">مفيش حاجة معروضة، ومفيش حالة اتحسبت.</p>
    </article>`;
  return shell(title, inner);
}
