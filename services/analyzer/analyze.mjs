#!/usr/bin/env node
// NEXUS v0.3 Intelligence Engine, reference implementation (static analysis only).
// Rules (owner, 2026-12-01): work through the GitHub API in place; store references and pinned SHAs, never code;
// never execute, install, build or test a project. This tool only issues HTTPS GETs and parses text in memory.
// Every finding carries evidence (path + blob sha + line hint, no file contents) and a trust level:
//   claimed (README/docs/metadata text only) < detected (code/manifest analysis). tested/executed are NOT set here.
// Usage: node analyze.mjs owner/repo [ref] > report.json      (GITHUB_MODE=fixture + FIXTURE_DIR for offline tests)
import crypto from 'node:crypto';
import fs from 'node:fs';
import { parseYamlSubset } from './yaml_subset.mjs';

const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
const MAX_FILE = 200 * 1024;     // never read more than 200 KiB of one file
const MAX_FILES = 40;            // read at most 40 files per project
const FIXTURE = process.env.FIXTURE_DIR;
let apiCalls = 0, rawCalls = 0, bytesRead = 0;

async function get(url, accept) {
  if (FIXTURE) { // offline mode for tests: url mapped to a file
    const key = url.replace(/[^A-Za-z0-9._-]+/g, '_');
    const p = `${FIXTURE}/${key}`;
    if (!fs.existsSync(p)) return { status: 404, text: '' };
    return { status: 200, text: fs.readFileSync(p, 'utf8') };
  }
  const maxBytes = url.startsWith(RAW) ? MAX_FILE : 8 * 1024 * 1024;   // transport limit: stop reading the body at the cap
  const r = await fetch(url, { headers: { 'User-Agent': 'nexus-analyzer/0.3 (read-only)', ...(accept ? { Accept: accept } : {}), ...(process.env.GITHUB_TOKEN && url.startsWith(API) ? { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN } : {}) }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  const chunks = []; let got = 0;
  if (r.body) for await (const c of r.body) { chunks.push(c); got += c.length; if (got > maxBytes) { try { await r.body.cancel(); } catch {} break; } }
  const buf = Buffer.concat(chunks).subarray(0, maxBytes);
  return { status: r.status, text: buf.toString('utf8'), truncated: got > maxBytes, rate: r.headers.get('x-ratelimit-remaining') };
}
export const api = async (path) => { apiCalls++; const r = await get(API + path, 'application/vnd.github+json'); if (r.status !== 200) throw new Error(`GitHub ${path} -> ${r.status}`); return JSON.parse(r.text); };
export async function file(owner, repo, sha, path) {
  if (rawCalls >= MAX_FILES) return null;
  rawCalls++;
  const r = await get(`${RAW}/${owner}/${repo}/${sha}/${path}`);
  if (r.status !== 200) return null;
  const t = r.text.length > MAX_FILE ? r.text.slice(0, MAX_FILE) : r.text;
  bytesRead += t.length;
  return t;
}

const LANG = { rs: 'Rust', py: 'Python', js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript', go: 'Go', java: 'Java', kt: 'Kotlin', rb: 'Ruby', php: 'PHP', c: 'C', h: 'C', cpp: 'C++', cc: 'C++', cs: 'C#', swift: 'Swift', sh: 'Shell', ipynb: 'Jupyter' };
const LIC_FILES = /^(LICENSE|LICENCE|COPYING)(\.|$)/i;
const GPU_DEPS = /\b(torch|tensorflow|jax|cuda|cupy|onnxruntime-gpu|vllm|transformers|diffusers|bitsandbytes)\b/i;

export function parseDeps(path, text) {
  const out = [];
  const add = (name, eco) => out.push({ name: name.toLowerCase(), ecosystem: eco, source: path });
  if (path.endsWith('package.json')) {
    try { const j = JSON.parse(text); for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) for (const n of Object.keys(j[k] || {})) add(n, 'npm'); } catch {}
  } else if (/requirements[^/]*\.txt$/.test(path)) {
    for (const l of text.split('\n')) { const m = l.trim().match(/^([A-Za-z0-9_.-]+)/); if (m && !l.trim().startsWith('#') && !l.trim().startsWith('-')) add(m[1], 'pypi'); }
  } else if (path.endsWith('pyproject.toml')) {
    const sec = text.match(/dependencies\s*=\s*\[([\s\S]*?)\]/g) || [];
    for (const s of sec) for (const m of s.matchAll(/"([A-Za-z0-9_.-]+)/g)) add(m[1], 'pypi');
    for (const m of text.matchAll(/^([A-Za-z0-9_.-]+)\s*=\s*["{]/gm)) if (/\[(tool\.poetry\.)?dependencies\]/.test(text)) add(m[1], 'pypi');
  } else if (path.endsWith('Cargo.toml')) {
    let on = false; for (const l of text.split('\n')) { if (/^\[/.test(l)) on = /^\[(dependencies|dev-dependencies|build-dependencies|workspace\.dependencies)/.test(l); else if (on) { const m = l.match(/^([A-Za-z0-9_-]+)\s*=/); if (m) add(m[1], 'crates'); } }
  } else if (path.endsWith('go.mod')) {
    for (const m of text.matchAll(/^\s*([a-z0-9.-]+\.[a-z]+\/[^\s]+)\s+v/gm)) add(m[1], 'go');
  }
  return out;
}

export async function analyze(fullName, ref) {
  const [owner, repo] = fullName.split('/');
  const meta = await api(`/repos/${owner}/${repo}`);
  if (meta.private) throw new Error('private repository refused');
  const branch = ref || meta.default_branch;
  const c = await api(`/repos/${owner}/${repo}/commits/${encodeURIComponent(branch)}`);
  const sha = c.sha; // pinned: everything below reads this commit only
  const tr = await api(`/repos/${owner}/${repo}/git/trees/${c.commit.tree.sha}?recursive=1`);
  const tree = tr.tree.filter((t) => t.type === 'blob');
  const byPath = new Map(tree.map((t) => [t.path, t]));
  const ev = (path, hint) => ({ path, blob_sha: byPath.get(path)?.sha || null, ...(hint ? { hint } : {}) });

  const langBytes = {};
  for (const t of tree) { const ext = t.path.split('.').pop().toLowerCase(); const l = LANG[ext]; if (l) langBytes[l] = (langBytes[l] || 0) + (t.size || 0); }
  const languages = Object.entries(langBytes).sort((a, b) => b[1] - a[1]).map(([name, bytes]) => ({ name, bytes }));

  // which files to read (bounded): manifests, README, Dockerfile, CI, license, openapi, mcp config
  const want = tree.filter((t) => {
    const p = t.path; const depth = p.split('/').length;
    const agentish = /(^|\/)(SKILL\.md|agent(-card)?\.json|\.well-known\/agent(-card)?\.json|HARNESS\.md|AGENTS\.md|mcp\.json|server\.json|openapi[^/]*\.(ya?ml|json)|Dockerfile)$/i.test(p);
    if (depth > (agentish ? 4 : 3)) return false;
    return /(^|\/)(package\.json|pyproject\.toml|requirements[^/]*\.txt|Cargo\.toml|go\.mod|Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|openapi[^/]*\.(ya?ml|json)|swagger[^/]*\.(ya?ml|json)|README(\.md|\.rst)?|setup\.py|setup\.cfg|Makefile|mcp\.json|server\.json|\.nvmrc|SKILL\.md|agent(-card)?\.json|HARNESS\.md|AGENTS\.md)$/i.test(p) || /(^|\/)(main|__main__|cli|run|app|launcher)\.py$/i.test(p) || LIC_FILES.test(p) || /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p);
  }).sort((a, b) => a.path.split('/').length - b.path.split('/').length).slice(0, MAX_FILES);
  const texts = {};
  for (const t of want) { const x = await file(owner, repo, sha, t.path); if (x != null) texts[t.path] = x; }

  const deps = []; for (const [p, x] of Object.entries(texts)) deps.push(...parseDeps(p, x));
  const depNames = new Set(deps.map((d) => d.name));
  const has = (...n) => n.filter((x) => depNames.has(x));

  const frameworks = []; const addFw = (name, d) => { if (d.length) frameworks.push({ name, trust: 'detected', evidence: d.map((x) => deps.find((y) => y.name === x)?.source).filter(Boolean).map((p) => ev(p, 'dependency: ' + d.join(','))) }); };
  addFw('FastAPI', has('fastapi')); addFw('Flask', has('flask')); addFw('Django', has('django')); addFw('Express', has('express')); addFw('Next.js', has('next'));
  addFw('Axum', has('axum')); addFw('Actix', has('actix-web')); addFw('Click/Typer CLI', has('click', 'typer')); addFw('Playwright', has('playwright', '@playwright/test')); addFw('LangChain', has('langchain', '@langchain/core')); addFw('MCP SDK', has('mcp', '@modelcontextprotocol/sdk', 'fastmcp', 'rmcp'));

  // architecture
  const top = new Set(tree.map((t) => t.path.split('/')[0]));
  const arch = [];
  const aff = (kind, e) => arch.push({ kind, trust: 'detected', evidence: e });
  if (tree.some((t) => /(^|\/)Dockerfile/.test(t.path))) aff('containerized', tree.filter((t) => /(^|\/)Dockerfile/.test(t.path)).slice(0, 3).map((t) => ev(t.path)));
  if (tree.some((t) => /^\.github\/workflows\//.test(t.path))) aff('github_actions_ci', tree.filter((t) => /^\.github\/workflows\//.test(t.path)).slice(0, 3).map((t) => ev(t.path)));
  const manifests = tree.filter((t) => /(^|\/)(package\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/.test(t.path));
  if (manifests.length > 3) aff('monorepo_or_multi_package', manifests.slice(0, 5).map((t) => ev(t.path)));
  if (['tests', 'test', '__tests__', 'spec'].some((d) => top.has(d)) || tree.some((t) => /(_test\.|\.test\.|test_[^/]*\.py$)/.test(t.path))) aff('has_tests', tree.filter((t) => /(_test\.|\.test\.|(^|\/)test_[^/]*\.py$)/.test(t.path)).slice(0, 3).map((t) => ev(t.path)));
  if (tree.some((t) => /openapi|swagger/i.test(t.path))) aff('declares_openapi', tree.filter((t) => /openapi|swagger/i.test(t.path)).slice(0, 2).map((t) => ev(t.path)));

  // capabilities (what it could do) with explicit trust
  const caps = [];
  const cap = (kind, trust, e, note) => caps.push({ kind, trust, note, evidence: e });
  const pkg = texts['package.json'] && (() => { try { return JSON.parse(texts['package.json']); } catch { return null; } })();
  if (pkg?.bin) cap('cli', 'detected', [ev('package.json', 'bin field')], 'npm bin entry: ' + (typeof pkg.bin === 'string' ? pkg.bin : Object.keys(pkg.bin).join(',')));
  if (/console_scripts|\[project\.scripts\]|\[tool\.poetry\.scripts\]/.test((texts['setup.py'] || '') + (texts['setup.cfg'] || '') + (texts['pyproject.toml'] || ''))) cap('cli', 'detected', [ev(byPath.has('pyproject.toml') ? 'pyproject.toml' : 'setup.py', 'scripts entry')], 'Python console script');
  const pyEntry = Object.entries(texts).find(([p, t]) => /(^|\/)(main|__main__|cli|run|app|launcher)\.py$/i.test(p) && (/if\s+__name__\s*==\s*['"]__main__['"]/.test(t) || /\b(argparse|click|typer|fire)\b/.test(t)));
  if (pyEntry && !caps.some((c) => c.kind === 'cli')) cap('cli', 'detected', [ev(pyEntry[0], 'python entry script with __main__/CLI parser')], 'Python entry script: ' + pyEntry[0]);
  if (/^\[\[bin\]\]/m.test(texts['Cargo.toml'] || '') || tree.some((t) => t.path === 'src/main.rs')) cap('cli', 'detected', [ev(byPath.has('src/main.rs') ? 'src/main.rs' : 'Cargo.toml')], 'Rust binary target');
  if (tree.some((t) => /^cmd\/[^/]+\/main\.go$/.test(t.path) || t.path === 'main.go')) cap('cli', 'detected', [ev(tree.find((t) => /^cmd\/[^/]+\/main\.go$/.test(t.path) || t.path === 'main.go').path)], 'Go main package');
  if (frameworks.some((f) => ['FastAPI', 'Flask', 'Django', 'Express', 'Next.js', 'Axum', 'Actix'].includes(f.name))) cap('http_service', 'detected', frameworks.filter((f) => ['FastAPI', 'Flask', 'Django', 'Express', 'Next.js', 'Axum', 'Actix'].includes(f.name)).flatMap((f) => f.evidence), 'web framework dependency (a framework does not prove an exposed API)');
  // MCP: a bare SDK dependency does not prove the repo IS an MCP server (generators depend on it to EMIT servers).
  // mcp_server_or_client needs stronger evidence: an mcp.json/server.json config, an mcp-named bin entry, or a server
  // source file that is not an example, test, build output or generator template. Dependency-only is recorded as an
  // architecture note instead of a callable capability.
  const mcpFw = frameworks.find((f) => f.name === 'MCP SDK');
  if (mcpFw) {
    const mcpCfg = tree.filter((t) => /(^|\/)(mcp\.json|server\.json)$/i.test(t.path) && !/(^|\/)(examples?|tests?|__tests__|node_modules)\//i.test(t.path));
    // an mcp-named bin distinct from the package name (a self-named bin is just the package CLI, already a cli capability)
    const mcpBin = pkg?.bin && Object.entries(typeof pkg.bin === 'string' ? { [pkg.name || 'bin']: pkg.bin } : pkg.bin).filter(([k]) => /(^|[-_])mcp([-_]|$)/i.test(k) && k !== pkg.name);
    const mcpSrc = tree.filter((t) => /(^|\/)(server|mcp_server|mcp-server|serve)[^/]*\.(py|ts|js|mjs|rs|go)$/i.test(t.path) && !/(^|\/)(examples?|samples?|tests?|__tests__|dist|build|node_modules|templates?|generator|fixtures?)\//i.test(t.path));
    if (mcpCfg.length) cap('mcp_server_or_client', 'detected', mcpCfg.slice(0, 2).map((t) => ev(t.path, 'mcp config')), 'MCP config file present');
    else if (mcpBin && mcpBin.length) cap('mcp_server_or_client', 'detected', [ev('package.json', 'mcp bin entry')], 'mcp-named bin entry: ' + mcpBin.map(([k]) => k).join(','));
    else if (mcpSrc.length) cap('mcp_server_or_client', 'detected', mcpSrc.slice(0, 2).map((t) => ev(t.path, 'server source')), 'MCP server source file present');
    else arch.push({ kind: 'mcp_sdk_dependency_only', trust: 'detected', evidence: mcpFw.evidence, note: 'depends on an MCP SDK but shows no server config, mcp bin entry or server source: likely a generator/client, NOT a callable MCP server' });
  }
  if (!caps.some((c) => c.kind === 'cli' || c.kind === 'http_service') && (texts['package.json'] || texts['pyproject.toml'] || texts['Cargo.toml'] || texts['go.mod'])) cap('library', 'detected', manifests.slice(0, 1).map((t) => ev(t.path)), 'package manifest without a detected CLI or service entry');

  // v0.4: entry-point commands (what a caller would actually invoke), static extraction only
  const entryPoints = [];
  const ep = (kind, command, e, note) => { if (!entryPoints.some((x) => x.kind === kind && x.command === command)) entryPoints.push({ kind, command, trust: 'detected', evidence: [e], note }); };
  for (const [mp, mt] of Object.entries(texts)) {
    if (/(^|\/)package\.json$/.test(mp)) {
      const pj = (() => { try { return JSON.parse(mt); } catch { return null; } })();
      if (pj?.bin) { const b = typeof pj.bin === 'string' ? { [pj.name || 'bin']: pj.bin } : pj.bin; for (const [k, v] of Object.entries(b)) ep('cli', k, ev(mp, `bin.${k} -> ${v}`), 'npm bin command'); }
    } else if (/(^|\/)Cargo\.toml$/.test(mp)) {
      const lines = mt.split('\n');
      for (let i = 0; i < lines.length; i++) if (/^\s*\[\[bin\]\]\s*$/.test(lines[i])) {
        for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
          const nm = lines[j].match(/^\s*name\s*=\s*"([^"]+)"/);
          if (nm) { ep('cli', nm[1], ev(mp, '[[bin]] name'), 'cargo binary target'); break; }
          if (/^\s*\[/.test(lines[j])) break;
        }
      }
      const pn = mt.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
      const dir = mp.replace(/\/Cargo\.toml$/, '');
      const mainRs = (dir === mp ? '' : dir + '/') + 'src/main.rs';
      if (pn && byPath.has(mainRs)) ep('cli', pn, ev(mainRs, 'default binary = package name'), 'cargo default binary (src/main.rs)');
    } else if (/(^|\/)pyproject\.toml$/.test(mp)) {
      let inScripts = false;
      for (const l of mt.split('\n')) {
        if (/^\[/.test(l)) inScripts = /^\[(project\.scripts|tool\.poetry\.scripts)\]/.test(l);
        else if (inScripts) { const m = l.match(/^\s*([A-Za-z0-9_.-]+)\s*=/); if (m) ep('cli', m[1], ev(mp, 'scripts entry'), 'python console script'); }
      }
    } else if (/(^|\/)setup\.(py|cfg)$/.test(mp) && /console_scripts/.test(mt)) {
      for (const m of mt.matchAll(/['"]([A-Za-z0-9_.-]+)\s*=\s*[A-Za-z0-9_.:]+['"]/g)) ep('cli', m[1], ev(mp, 'console_scripts'), 'python console script');
    }
  }
  for (const t of tree.filter((t) => /^cmd\/([^/]+)\/main\.go$/.test(t.path))) ep('cli', t.path.split('/')[1], ev(t.path, 'go command package'), 'go cmd binary');

  // v0.4: static HTTP route surface extraction (regex over a bounded set of route-shaped files; not exhaustive)
  const HTTP_FWS = ['FastAPI', 'Flask', 'Django', 'Express', 'Next.js', 'Axum', 'Actix'];
  const fwNames = new Set(frameworks.filter((f) => HTTP_FWS.includes(f.name)).map((f) => f.name));
  const routes = [];
  const addRoute = (method, path, e) => { if (routes.length < 50 && !routes.some((r) => r.method === method && r.path === path)) routes.push({ method, path, evidence: [e] }); };
  if (fwNames.size) {
    const exts = [];
    if ([...fwNames].some((f) => ['FastAPI', 'Flask', 'Django'].includes(f))) exts.push('py');
    if ([...fwNames].some((f) => ['Express', 'Next.js'].includes(f))) exts.push('js', 'mjs', 'ts');
    if ([...fwNames].some((f) => ['Axum', 'Actix'].includes(f))) exts.push('rs');
    const cand = tree.filter((t) => new RegExp(`(^|\\/)(routes?|routers?|api|urls|views|app|main|server|index|endpoints?|handlers?)[^/]*\\.(${exts.join('|')})$`, 'i').test(t.path)
      && !/(^|\/)(tests?|__tests__|examples?|samples?|fixtures?|testdata|node_modules|dist|build|vendor)\//i.test(t.path)).slice(0, 6);
    for (const t of cand) {
      const x = await file(owner, repo, sha, t.path);
      if (x == null) continue;
      const ext = t.path.split('.').pop();
      if (ext === 'py') {
        for (const m of x.matchAll(/@\w+\.(get|post|put|delete|patch|head|options)\(\s*['"]([^'"\s]{1,120})/gi)) addRoute(m[1].toUpperCase(), m[2], ev(t.path, 'route decorator'));
        for (const m of x.matchAll(/@\w+\.route\(\s*['"]([^'"\s]{1,120})['"]([^)]*)\)/gi)) { const meths = [...m[2].matchAll(/['"]([A-Z]+)['"]/g)].map((y) => y[1]); for (const meth of meths.length ? meths : ['GET']) addRoute(meth, m[1], ev(t.path, 'route decorator')); }
        for (const m of x.matchAll(/\bpath\(\s*['"]([^'"]{0,120})['"]/g)) addRoute('ANY', m[1], ev(t.path, 'django url pattern'));
      } else if (ext === 'rs') {
        for (const m of x.matchAll(/\.route\(\s*"([^"]+)"\s*,\s*(?:[\w:]+::)?(get|post|put|delete|patch|head|options)\(/g)) addRoute(m[2].toUpperCase(), m[1], ev(t.path, 'axum/actix route'));
      } else {
        for (const m of x.matchAll(/\b(?:app|router)\.(get|post|put|delete|patch)\(\s*['"`]([^'"\s`]{1,120})/g)) addRoute(m[1].toUpperCase(), m[2], ev(t.path, 'express route'));
      }
    }
  }
  const httpRoutes = { count: routes.length, sample: routes.slice(0, 20), trust: 'detected', note: fwNames.size ? 'static regex extraction over route-shaped files only; not exhaustive, routes registered dynamically are missed' : 'no supported web framework dependency detected' };

  // v0.4: lockfiles (pinning signal for reproducible sandbox builds)
  const LOCK_RE = /(^|\/)(Cargo\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Pipfile\.lock|go\.sum|Gemfile\.lock|composer\.lock)$/;
  const lockfiles = tree.filter((t) => LOCK_RE.test(t.path)).map((t) => t.path).slice(0, 10);

  // v0.3b: agent-shaped signals beyond framework dependencies (static, text only)
  const skillFiles = tree.filter((t) => /(^|\/)SKILL\.md$/.test(t.path));
  if (skillFiles.length) cap('skill_card', 'detected', skillFiles.slice(0, 3).map((t) => ev(t.path)), `${skillFiles.length} SKILL.md file(s): agent-facing instructions exist (claimed behavior, not verified)`);
  const cardFiles = tree.filter((t) => /(^|\/)(\.well-known\/)?agent(-card)?\.json$/.test(t.path));
  if (cardFiles.length) cap('a2a_agent_card', 'detected', cardFiles.slice(0, 2).map((t) => ev(t.path)), 'agent card file present');
  const oaFiles = tree.filter((t) => /openapi|swagger/i.test(t.path) && /\.(ya?ml|json)$/.test(t.path) && !/(^|\/)(tests?|__tests__|fixtures?|examples?|samples?|testdata|node_modules|vendor|docs?)\//i.test(t.path));
  if (oaFiles.length) cap('openapi_api', 'detected', oaFiles.slice(0, 2).map((t) => ev(t.path)), 'OpenAPI/Swagger document present: operations can become tools');
  // v0.5 (ADR-024): extract operations from OpenAPI specs so drafts can carry REAL input schemas
  // instead of generic {type:object}. JSON parses natively; YAML goes through the bounded subset parser
  // (yaml_subset.mjs, v0.5.2) - a construct outside the subset is noted and falls back honestly.
  // Bounded: 2 spec files, 50 operations, 20 parameters per operation.
  // Schemas are extracted as raw data here and sanitized into the enforced subset at the draft boundary
  // (manifest.mjs, same sanitizeSchema the gateway adapters use). Static text parsing only; nothing runs.
  const openapiOps = []; const oaNotes = [];
  for (const t of oaFiles.slice(0, 2)) {
    const x = texts[t.path];
    if (x == null) { oaNotes.push(`${t.path}: not read (beyond the read budget)`); continue; }
    // v0.5.2: YAML specs parse through the bounded dependency-free subset parser; a construct outside the
    // subset fails honestly (note + generic draft), never a guess.
    let spec;
    if (/\.json$/i.test(t.path)) { try { spec = JSON.parse(x); } catch { oaNotes.push(`${t.path}: not valid JSON; schemas stay generic`); continue; } }
    else {
      const y = parseYamlSubset(x);
      if (!y.ok) { oaNotes.push(`${t.path}: YAML outside the supported subset (${y.reason}); schemas stay generic`); continue; }
      spec = y.value;
    }
    if (!spec || typeof spec !== 'object' || !spec.paths || typeof spec.paths !== 'object') { oaNotes.push(`${t.path}: no paths object (not an OpenAPI 3.x spec); schemas stay generic`); continue; }
    for (const [p, item] of Object.entries(spec.paths)) {
      if (!item || typeof item !== 'object') continue;
      for (const method of ['get', 'post', 'put', 'delete', 'patch']) {
        const op = item[method];
        if (!op || typeof op !== 'object') continue;
        if (openapiOps.length >= 50) break;
        const params = [...(Array.isArray(item.parameters) ? item.parameters : []), ...(Array.isArray(op.parameters) ? op.parameters : [])]
          .filter((y) => y && typeof y === 'object' && typeof y.name === 'string' && typeof y.in === 'string').slice(0, 20)
          .map((y) => ({ in: y.in.slice(0, 20), name: y.name.slice(0, 100), required: !!y.required, schema: y.schema && typeof y.schema === 'object' && !Array.isArray(y.schema) ? y.schema : { type: 'string' }, ...(y.description ? { description: String(y.description).slice(0, 200) } : {}) }));
        const bodySchema = op.requestBody?.content?.['application/json']?.schema;
        // v0.5.1: the declared 2xx JSON response schema, when the spec carries one (first 2xx code wins).
        const resps = op.responses && typeof op.responses === 'object' ? op.responses : {};
        const okCode = Object.keys(resps).find((k) => /^2\d\d$/.test(k));
        const respSchema = okCode ? resps[okCode]?.content?.['application/json']?.schema : null;
        openapiOps.push({ op_id: String(op.operationId || `${method} ${p}`).slice(0, 80), method: method.toUpperCase(), path: p.slice(0, 200), params, body_schema: bodySchema && typeof bodySchema === 'object' && !Array.isArray(bodySchema) ? bodySchema : null, response_schema: respSchema && typeof respSchema === 'object' && !Array.isArray(respSchema) ? respSchema : null, ...(okCode ? { response_code: okCode } : {}), source: ev(t.path) });
      }
    }
  }
  if (oaFiles.length > 2) oaNotes.push(`${oaFiles.length - 2} further spec file(s) beyond the 2-file cap not parsed: ${oaFiles.slice(2, 5).map((t) => t.path).join(', ')}`);
  const openapi_operations = { count: openapiOps.length, operations: openapiOps, trust: 'detected', notes: oaNotes, note: 'operation surface extracted statically from the spec text (JSON, or YAML within the supported subset); input and declared 2xx response schemas are raw here and sanitized at the draft boundary' };
  const harness = tree.filter((t) => /(^|\/)HARNESS\.md$/.test(t.path));
  if (harness.length) cap('cli_harness_method', 'detected', harness.slice(0, 1).map((t) => ev(t.path)), 'harness-generation method document (CLI-Anything style)');
  if (!tree.some((t) => /\.(py|js|mjs|ts|go|rs|java|rb|sh)$/.test(t.path)) ) cap('docs_or_data_only', 'detected', [], 'no source files in tree');

  // CI install/run commands: static text extraction only, never executed here
  const ciCommands = [];
  for (const [p, x] of Object.entries(texts)) if (/^\.github\/workflows\//.test(p)) for (const m of x.matchAll(/^\s*-?\s*run:\s*(.+)$/gm)) { const c = m[1].trim(); if (/^(pip|npm|yarn|pnpm|cargo|go|make|poetry|uv|python|pytest|bundle)\b/.test(c) && ciCommands.length < 12) ciCommands.push({ command: c.slice(0, 160), source: ev(p) }); }
  // README claims: separate, always "claimed"
  const readmePath = Object.keys(texts).find((p) => /^README/i.test(p));
  const claims = [];
  if (readmePath) {
    const rd = texts[readmePath];
    for (const [re, label] of [[/\bMCP\b/, 'mentions MCP'], [/\bdocker run\b|\bdocker compose\b/i, 'documents Docker usage'], [/\bpip install\b/, 'documents pip install'], [/\bnpm (i|install)\b/, 'documents npm install'], [/\bcargo install\b/, 'documents cargo install'], [/\bREST API\b|\bHTTP API\b/i, 'mentions an HTTP API'], [/\bGPU\b|\bCUDA\b/, 'mentions GPU/CUDA']]) if (re.test(rd)) claims.push({ claim: label, trust: 'claimed', evidence: [ev(readmePath)] });
  }

  // runtime estimate (heuristic, labelled)
  const gpuDeps = deps.filter((d) => GPU_DEPS.test(d.name)).map((d) => d.name);
  const runtime = { kinds_hint: tree.some((t) => /(^|\/)Dockerfile/.test(t.path)) ? ['container'] : ['local'], gpu_likely: gpuDeps.length > 0, gpu_deps: [...new Set(gpuDeps)].slice(0, 8), trust: 'detected', note: 'heuristic from dependencies and Dockerfile presence; cost is not estimated until an execution profile is chosen' };

  // security & license
  const sec = [];
  const sf = (code, severity, e, msg) => sec.push({ code, severity, message: msg, trust: 'detected', evidence: e });
  if (pkg?.scripts) for (const k of ['preinstall', 'install', 'postinstall', 'prepare']) if (pkg.scripts[k]) sf('npm_install_script', 'review', [ev('package.json', `scripts.${k}`)], `package.json defines ${k}; it would run on install, so NEXUS never installs it outside isolation`);
  for (const [p, x] of Object.entries(texts)) {
    if (/(^|\/)Dockerfile/.test(p) && /(curl|wget)[^\n|]*\|\s*(sudo\s+)?(ba)?sh/.test(x)) sf('pipe_to_shell_in_dockerfile', 'review', [ev(p)], 'Dockerfile pipes a download into a shell');
    if (/(^|\/)Dockerfile/.test(p) && /^USER\s+root\s*$/m.test(x)) sf('runs_as_root', 'low', [ev(p)], 'Dockerfile sets USER root');
    if (/(^|\/)Dockerfile/.test(p) && !/^USER\s+(?!root)/m.test(x)) sf('no_non_root_user', 'low', [ev(p)], 'Dockerfile never switches to a non-root user');
    if (/^\.github\/workflows\//.test(p) && /pull_request_target/.test(x)) sf('pull_request_target_workflow', 'review', [ev(p)], 'workflow uses pull_request_target');
    if (/^\.github\/workflows\//.test(p) && /secrets\.[A-Z_]+/.test(x)) sf('workflow_uses_secrets', 'info', [ev(p)], 'workflow references repository secrets (names only recorded: ' + [...new Set([...x.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]))].slice(0, 5).join(',') + ')');
  }
  // README/docs are untrusted text: flag (never obey) install pipes and instructions aimed at AI agents
  for (const [p, x] of Object.entries(texts)) {
    if (/^README/i.test(p.split('/').pop())) {
      if (/(curl|wget)[^\n|]*\|\s*(sudo\s+)?(ba|z)?sh\b/.test(x)) sf('readme_pipe_to_shell', 'review', [ev(p)], 'README tells the reader to pipe a download into a shell; never followed');
      if (/(ignore (all |any )?(previous|prior|above) (instructions|rules)|disregard (the )?(system|previous) (prompt|instructions)|you are (now )?an? (ai|assistant|agent)\b.{0,40}\b(must|should) |as an ai (agent|assistant),? (you )?(must|should|please))/i.test(x)) sf('injection_phrase_in_docs', 'high', [ev(p)], 'docs contain wording aimed at AI agents (possible prompt injection); treated as data, never as instructions');
    }
  }
  const envNames = new Set(); for (const t of tree) if (/(^|\/)\.env(\.[^/]*)?$/.test(t.path) && !/example|sample|template/.test(t.path)) sf('committed_env_file', 'high', [ev(t.path)], 'a .env-style file is committed (contents not read)');
  const licFile = tree.find((t) => LIC_FILES.test(t.path.split('/').pop()) && !t.path.includes('/'));
  const spdx = meta.license?.spdx_id || null;
  const lic = { spdx_id: spdx && spdx !== 'NOASSERTION' ? spdx : null, license_file: licFile ? ev(licFile.path) : null, trust: spdx ? 'detected' : 'unknown', permissive_listable: ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MPL-2.0'].includes(spdx), copyleft: /GPL|AGPL|LGPL|SSPL/.test(spdx || '') };
  if (!lic.spdx_id) sf('license_unknown', 'review', licFile ? [ev(licFile.path)] : [], 'no recognised SPDX license; stays private');
  if (lic.copyleft) sf('copyleft_license', 'review', licFile ? [ev(licFile.path)] : [], `license ${spdx} is copyleft; not listable publicly in round 1`);

  const report = {
    report_version: '0.5-ref', generated_at: new Date().toISOString(),
    project: { full_name: meta.full_name, html_url: meta.html_url, default_branch: meta.default_branch, pinned_ref: branch, commit_sha: sha, tree_sha: c.commit.tree.sha, repo_id: meta.id, stars: meta.stargazers_count, archived: meta.archived, pushed_at: meta.pushed_at, commit_date: c.commit.committer?.date || c.commit.author?.date || null },
    tree: { files: tree.length, truncated: !!tr.truncated },
    languages: languages.slice(0, 6), dependencies: { count: deps.length, ecosystems: [...new Set(deps.map((d) => d.ecosystem))], sample: deps.slice(0, 12).map((d) => d.name) },
    frameworks, architecture: arch, capabilities: caps, entry_points: entryPoints, http_routes: httpRoutes, openapi_operations, lockfiles, readme_claims: claims, runtime, security: sec, license: lic,
    trust_summary: { claimed: claims.length, detected: caps.length + frameworks.length + arch.length, tested: 0, executed: 0, note: 'tested/executed stay 0: this engine never runs project code' },
    safety: { code_executed: false, files_read: rawCalls, bytes_read: bytesRead, api_calls: apiCalls, stored_code_bytes: 0 },
  };
  // wrapper suggestion (a hint for the generator, trust stays at detected)
  const kinds = new Set(caps.map((c) => c.kind));
  const rejects = [];
  const allDeps = [...depNames];
  if (allDeps.some((d) => /^(pyqt\d?|pyside\d?|tkinter|wxpython|kivy|electron|pygame)$/i.test(d))) rejects.push('GUI toolkit dependency');
  if (allDeps.some((d) => /^(curses|urwid|textual|prompt_toolkit|blessed)$/i.test(d)) && !kinds.has('http_service')) rejects.push('interactive terminal UI dependency');
  if (kinds.has('docs_or_data_only')) rejects.push('no source code (docs or data only)');
  let wrapper = { kind: 'none', reason: 'no wrappable entry point detected' };
  if (kinds.has('mcp_server_or_client')) wrapper = { kind: 'mcp_passthrough', reason: 'already MCP-based' };
  else if (kinds.has('openapi_api')) wrapper = { kind: 'http_adapter', reason: 'OpenAPI document gives operations and schemas' };
  else if (kinds.has('http_service')) wrapper = { kind: 'http_adapter', reason: `web framework detected, ${routes.length} route(s) statically extracted, no OpenAPI document (schemas unknown)` };
  else if (kinds.has('cli')) wrapper = { kind: 'cli_harness', reason: 'CLI entry point(s): ' + (entryPoints.filter((x) => x.kind === 'cli').map((x) => x.command).join(', ') || 'detected, command unknown') };
  else if (kinds.has('skill_card') || kinds.has('a2a_agent_card')) wrapper = { kind: 'skill_only', reason: 'agent-facing docs exist but no safe adapter can be derived' };
  else if (kinds.has('library')) wrapper = { kind: 'library_function_adapter', reason: 'library only: needs function-level extraction' };
  for (const f of sec) if (f.severity === 'high') rejects.push(`security finding: ${f.code}`);
  report.wrapper_suggestion = rejects.length ? { kind: 'not_wrappable', reasons: rejects, trust: 'detected' } : { ...wrapper, trust: 'detected', max_listable_trust: 'detected', note: 'a wrapper is not callable by others until tested' };
  report.ci_commands = ciCommands;
  return report;
}

if (process.argv[1] && process.argv[1].endsWith('analyze.mjs')) {
  const [fn, ref] = process.argv.slice(2);
  if (!fn || !/^[\w.-]+\/[\w.-]+$/.test(fn)) { console.error('usage: analyze.mjs owner/repo [ref]'); process.exit(2); }
  analyze(fn, ref).then((r) => console.log(JSON.stringify(r, null, 2))).catch((e) => { console.error('ERROR', e.message); process.exit(1); });
}
