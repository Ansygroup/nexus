// Draft card for jackyzha0/quartz (MIT, pinned b7583817). The scout's static analysis reported one wrappable
// entry point (cli.run); this entry exists so the manifest's argv points at a real file that states the truth:
// the wrapper is not implemented, and the pinned project is never installed or run without owner approval for
// that exact commit. It validates its input and refuses, with a machine-readable code.
export function build(input) {
  if (!input || typeof input.markdown !== 'string' || input.markdown.length === 0) {
    return { ok: false, code: 'INPUT_INVALID', detail: 'markdown must be a non-empty string' };
  }
  return {
    ok: false,
    code: 'DRAFT_CARD',
    detail: 'quartz at b7583817fe77d09b83bc3c0bfc5a3882c1bd798a is a claimed capability: the sandbox wrapper is not implemented, and running the project needs the owner\'s approval for this exact commit (ADR-021).',
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let raw = '';
  process.stdin.on('data', (d) => (raw += d)).on('end', () => {
    let input = {};
    try { input = JSON.parse(raw || '{}'); } catch { console.log(JSON.stringify({ ok: false, code: 'INPUT_INVALID', detail: 'stdin is not JSON' })); process.exit(2); }
    const out = build(input);
    console.log(JSON.stringify(out));
    process.exit(out.ok ? 0 : 3);
  });
}
