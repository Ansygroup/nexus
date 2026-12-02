// Bounded YAML subset parser for OpenAPI specs (ADR-024 v0.5.2). No dependencies, nothing executed.
// Supports exactly what ordinary OpenAPI YAML needs: block mappings, block sequences, plain and quoted
// scalars, numbers/booleans/null, comments, and quoted keys (paths like '/users/{id}':).
// Anything outside the subset - anchors/aliases, tags, flow collections, block scalars (| >), folded
// continuations, tabs, multi-document - returns { ok: false, reason } and the caller falls back to the
// generic draft with an honest note. Never guesses: an unsupported construct is a failure, not a guess.
const UNSUPPORTED = /^(?:&|\*|!|\||>|\{|\[)/;

function stripComment(line) {
  let sq = false, dq = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (sq) { if (c === "'") { if (line[i + 1] === "'") i++; else sq = false; } continue; }
    if (dq) { if (c === '\\') i++; else if (c === '"') dq = false; continue; }
    if (c === "'") sq = true;
    else if (c === '"') dq = true;
    else if (c === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) return line.slice(0, i);
  }
  return line;
}

function splitKey(s) { // 'key: rest' honouring quoted keys; returns [key, rest] or null
  s = s.trim();
  if (s.startsWith('"') || s.startsWith("'")) {
    const q = s[0]; let i = 1;
    while (i < s.length) { if (s[i] === '\\' && q === '"') { i += 2; continue; } if (s[i] === q) { if (q === "'" && s[i + 1] === "'") { i += 2; continue; } break; } i++; }
    if (i >= s.length) return null;
    const rest = s.slice(i + 1);
    if (!rest.startsWith(':') || (rest.length > 1 && rest[1] !== ' ')) return null;
    return [parseScalar(s.slice(0, i + 1)), rest.slice(1).trim()];
  }
  const m = s.match(/^([^:]+):(\s|$)/);
  if (!m) return null;
  return [m[1].trim(), s.slice(m[0].length).trim()];
}

function parseScalar(s) {
  if (s === '') return null;
  if (UNSUPPORTED.test(s)) throw new Error(`unsupported YAML construct: ${s.slice(0, 20)}`);
  if (/^(null|Null|NULL|~)$/.test(s)) return null;
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (/^-?\d+$/.test(s) && s.length < 16) return parseInt(s, 10);
  if (/^-?(\d+\.\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return parseFloat(s);
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new Error('unterminated double-quoted scalar');
    try { return JSON.parse(s); } catch { throw new Error('bad double-quoted scalar'); }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new Error('unterminated single-quoted scalar');
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (/:\s/.test(s)) throw new Error('plain scalar contains ": " (ambiguous)');
  return s;
}

export function parseYamlSubset(text, { maxLines = 20000 } = {}) {
  const raw = String(text).split('\n');
  if (raw.length > maxLines) return { ok: false, reason: `over ${maxLines} lines` };
  const lines = [];
  for (const l of raw) {
    if (/\t/.test(l.replace(/^( +).*/, '$1')) || /^\t/.test(l)) return { ok: false, reason: 'tab indentation' };
    const stripped = stripComment(l).replace(/\s+$/, '');
    if (!stripped.trim()) continue;
    const indent = stripped.match(/^ */)[0].length;
    const content = stripped.trim();
    if (content === '---') { if (lines.length) return { ok: false, reason: 'multi-document YAML' }; continue; }
    if (content === '...') break;
    lines.push({ indent, content });
  }
  if (!lines.length) return { ok: false, reason: 'empty document' };

  const parseBlock = (i, indent) => {
    const isSeq = lines[i].content === '-' || lines[i].content.startsWith('- ');
    const out = isSeq ? [] : {};
    for (; i < lines.length;) {
      const { indent: ind, content } = lines[i];
      if (ind < indent) break;
      if (ind > indent) throw new Error(`unexpected deeper indent at line ${i + 1}`);
      if (isSeq) {
        if (content !== '-' && !content.startsWith('- ')) throw new Error(`mapping line inside a sequence at line ${i + 1}`);
        const rest = content === '-' ? '' : content.slice(2).trim();
        if (rest === '') {
          if (i + 1 < lines.length && lines[i + 1].indent > indent) { const [v, ni] = parseBlock(i + 1, lines[i + 1].indent); out.push(v); i = ni; }
          else { out.push(null); i++; }
        } else if (splitKey(rest)) {
          // map whose first key is inline after the dash; later keys sit one level deeper than '-'
          const mapIndent = indent + 2;
          const [k, v] = splitKey(rest);
          const obj = {};
          if (v === '') {
            if (i + 1 < lines.length && lines[i + 1].indent > mapIndent) { const [nv, ni] = parseBlock(i + 1, lines[i + 1].indent); obj[k] = nv; i = ni; }
            else { obj[k] = null; i++; }
          } else { obj[k] = parseScalar(v); i++; }
          while (i < lines.length && lines[i].indent === mapIndent && !lines[i].content.startsWith('- ') && lines[i].content !== '-') {
            const kv = splitKey(lines[i].content);
            if (!kv) throw new Error(`bad mapping line at line ${i + 1}`);
            if (kv[1] === '') {
              if (i + 1 < lines.length && lines[i + 1].indent > mapIndent) { const [nv, ni] = parseBlock(i + 1, lines[i + 1].indent); obj[kv[0]] = nv; i = ni; }
              else { obj[kv[0]] = null; i++; }
            } else { obj[kv[0]] = parseScalar(kv[1]); i++; }
          }
          out.push(obj);
        } else { out.push(parseScalar(rest)); i++; }
      } else {
        if (content === '-' || content.startsWith('- ')) throw new Error(`sequence line inside a mapping at line ${i + 1}`);
        const kv = splitKey(content);
        if (!kv) throw new Error(`bad mapping line at line ${i + 1}`);
        if (kv[1] === '') {
          if (i + 1 < lines.length && lines[i + 1].indent > indent) { const [v, ni] = parseBlock(i + 1, lines[i + 1].indent); out[kv[0]] = v; i = ni; }
          else { out[kv[0]] = null; i++; }
        } else { out[kv[0]] = parseScalar(kv[1]); i++; }
      }
    }
    return [out, i];
  };

  try {
    const [value, next] = parseBlock(0, lines[0].indent);
    if (next !== lines.length) return { ok: false, reason: `trailing content at line ${next + 1}` };
    if (!value || typeof value !== 'object') return { ok: false, reason: 'top level is not a mapping' };
    return { ok: true, value };
  } catch (e) {
    return { ok: false, reason: e.message.slice(0, 120) };
  }
}
