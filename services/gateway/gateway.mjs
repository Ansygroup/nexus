// NEXUS gateway (MVP-2..4 spine): registry + evidence recording + invocation. File-backed, dependency-free.
// Trust ladder per capability: claimed -> detected -> tested -> executed. The core's registry is the single source
// of that level (decision 2026-12-07): this gateway records evidence and stores the level the core last reported
// (applyCoreLevels), and never raises a level on its own. A passing contract test is evidence, not a level.
// Invocation by other agents requires level >= tested, read through levelOf() at call time.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { validate } from './lib/validate.mjs';

export const LEVELS = ['claimed', 'detected', 'tested', 'executed'];
const rank = (l) => LEVELS.indexOf(l);

export class Gateway {
  constructor({ dataDir, runtime, runtimes = null, levelOf = null }) {
    this.dir = dataDir; this.runtime = runtime; this._runtimes = runtimes; this._levelOf = levelOf; fs.mkdirSync(dataDir, { recursive: true });
    this.regFile = path.join(dataDir, 'registry.json'); this.execFile = path.join(dataDir, 'executions.jsonl');
    this.reg = fs.existsSync(this.regFile) ? JSON.parse(fs.readFileSync(this.regFile, 'utf8')) : { capabilities: {} };
  }
  save() { fs.writeFileSync(this.regFile, JSON.stringify(this.reg, null, 2)); }
  // Register every capability of a manifest for a repo pinned at an exact commit. Starts at `detected` only if the manifest
  // declares evidence of analysis; otherwise `claimed`. Re-registering at a different SHA resets the level (trust decreases on change).
  register({ manifest, repo, commitSha, examples = {}, evidence = [] }) {
    if (!/^[0-9a-f]{40}$/.test(commitSha)) throw new Error('commitSha must be 40 hex');
    const out = [];
    for (const c of manifest.capabilities) {
      const prev = this.reg.capabilities[c.key];
      const sameSha = prev && prev.commit_sha === commitSha;
      this.reg.capabilities[c.key] = {
        key: c.key, repo, commit_sha: commitSha, description: c.description, input_schema: c.input_schema, output_schema: c.output_schema,
        runtime: c.runtime, permissions: c.permissions, execution_policy: c.execution_policy, entrypoint: c.entrypoint,
        examples: examples[c.key] || [], level: sameSha ? prev.level : 'claimed', evidence: sameSha ? prev.evidence : evidence,
        registered_at: new Date().toISOString(),
      };
      if (prev && !sameSha) this.reg.capabilities[c.key].evidence.push({ type: 'reset', reason: `source commit changed ${prev.commit_sha.slice(0, 7)} -> ${commitSha.slice(0, 7)}; re-verification required`, at: new Date().toISOString() });
      out.push(this.reg.capabilities[c.key]);
    }
    this.save(); return out;
  }
  describe(key) { const c = this.reg.capabilities[key]; if (!c) throw new Error('unknown capability ' + key); return c; }
  // The record plus the level the core reports now. describe() shows the copy; a tool that answers with the copy
  // while invoke refuses on the live level reads as a lie in the same session.
  async describeLive(key) {
    const c = this.describe(key);
    const level = await this.levelOf(c);
    return { ...c, level, level_as_of: level === c.level ? (c.level_as_of ?? null) : null, level_source: this._levelOf ? 'core' : 'local copy (no resolver wired)' };
  }
  // The one writer of a capability's level: what the core's registry reported. Nothing local raises it.
  applyCoreLevels(items) {
    let changed = 0;
    for (const it of items || []) {
      const c = this.reg.capabilities[it?.key];
      if (!c || !LEVELS.includes(it?.evidence_level)) continue;
      if (c.level !== it.evidence_level) { c.level = it.evidence_level; c.level_as_of = new Date().toISOString(); changed++; }
    }
    if (changed) this.save();
    return changed;
  }
  // The level used to decide callability. With a resolver wired in (RustRegistry), it is read live from the core;
  // otherwise it is the level the core last reported, which is the only thing this file ever stores.
  async levelOf(c) {
    if (this._levelOf) { const l = await this._levelOf(c); return LEVELS.includes(l) ? l : 'claimed'; }
    return c.level ?? 'claimed';
  }
  // Discovery: keyword match on key/description; filter by minimum trust level. Never returns input_schema internals beyond the contract.
  // Discovery reads each level through levelOf() like invoke does, so a stale local copy can neither hide nor show a
  // capability. level_as_of is set only when the live level equals the one the core last reported.
  async search({ query = '', min_level = 'claimed' } = {}) {
    const q = query.toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    for (const c of Object.values(this.reg.capabilities)) {
      if (!q.every((w) => (c.key + ' ' + c.description).toLowerCase().includes(w))) continue;
      const level = await this.levelOf(c);
      if (rank(level) < rank(min_level)) continue;
      out.push({ key: c.key, description: c.description, level, level_as_of: level === c.level ? (c.level_as_of ?? null) : null, repo: c.repo, commit_sha: c.commit_sha, input_schema: c.input_schema, output_schema: c.output_schema, runtime: c.runtime.kinds, side_effects: c.permissions });
    }
    return out;
  }
  logExec(rec) { fs.appendFileSync(this.execFile, JSON.stringify(rec) + '\n'); }
  // A capability declares the runtime it needs. Sending it to a different one is how it silently runs somewhere it was
  // never tested, so when the declared kind is not configured the answer is a refusal, not the nearest runtime.
  runtimeFor(c) {
    const kinds = c.runtime?.kinds ?? [];
    if (!this._runtimes) return { kind: kinds[0] ?? 'github_actions', runtime: this.runtime };
    for (const k of kinds) if (this._runtimes[k]) return { kind: k, runtime: this._runtimes[k] };
    return null;
  }
  async run(c, input, { purpose }) {
    const ierr = validate(c.input_schema, input);
    if (ierr.length) return { ok: false, error: { code: 'invalid_input', details: ierr } };
    const picked = this.runtimeFor(c);
    if (!picked) {
      const declared = (c.runtime?.kinds ?? []).join('|') || 'none';
      const served = Object.keys(this._runtimes || {}).join('|') || 'none';
      return { ok: false, error: { code: 'runtime_unavailable', message: `capability ${c.key} declares runtime ${declared}; this gateway serves ${served}`, details: [] } };
    }
    const executionId = crypto.randomUUID(); const started = new Date().toISOString();
    const res = await picked.runtime.execute({ executionId, capability: c.key, commitSha: c.commit_sha, input });
    let verdict = { ok: false, error: { code: res.status } };
    if (res.status === 'succeeded') {
      const oerr = validate(c.output_schema, res.output);
      const shaOk = res.meta?.pinned_commit_sha === c.commit_sha;
      verdict = oerr.length ? { ok: false, error: { code: 'invalid_output', details: oerr } } : !shaOk ? { ok: false, error: { code: 'sha_mismatch' } } : { ok: true, output: res.output };
    }
    const rec = { execution_id: executionId, capability: c.key, purpose, repo: c.repo, pinned_commit_sha: c.commit_sha, started_at: started, finished_at: new Date().toISOString(), runtime: picked.kind, run_id: res.run_id ?? null, run_url: res.run_url ?? null, run_commit_sha: res.run_head_sha ?? null, runtime_status: res.status, duration_ms: res.duration_ms, events: res.events, ok: verdict.ok, error: verdict.error ?? null, input_sha256: crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex'), output_sha256: verdict.ok ? crypto.createHash('sha256').update(JSON.stringify(res.output)).digest('hex') : null };
    this.logExec(rec);
    return { ...verdict, execution: rec };
  }
  // Contract test: run the capability's declared example input through the runtime; output must satisfy the output schema.
  async verify(key) {
    const c = this.describe(key); const ex = c.examples[0];
    if (!ex) throw new Error('no contract example declared for ' + key);
    const r = await this.run(c, ex.input, { purpose: 'contract_test' });
    const ev = { type: 'contract_test', ok: r.ok, execution_id: r.execution?.execution_id, run_url: r.execution?.run_url, pinned_commit_sha: c.commit_sha, at: new Date().toISOString(), error: r.error ?? null };
    c.evidence.push(ev);
    this.save();
    // Evidence only. A passing contract test is not a level: the core decides that, and it needs a published artifact.
    return { ok: r.ok, level: await this.levelOf(c), evidence: ev };
  }
  // Invocation by an external agent. Level >= tested, as the core reports it, is required; a successful real
  // invocation records invocation evidence and claims no level of its own.
  async invoke(key, input) {
    const c = this.describe(key);
    const level = await this.levelOf(c);
    if (rank(level) < rank('tested')) return { ok: false, error: { code: 'not_verified', message: `capability is ${level}; only tested or executed capabilities are callable` } };
    const r = await this.run(c, input, { purpose: 'invocation' });
    if (r.ok) { c.evidence.push({ type: 'invocation', execution_id: r.execution.execution_id, run_url: r.execution.run_url, pinned_commit_sha: c.commit_sha, at: new Date().toISOString() }); this.save(); }
    return { ok: r.ok, output: r.output, error: r.error, level: await this.levelOf(c), execution: r.execution };
  }
}
