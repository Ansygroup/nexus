// NEXUS job surface (ADR-032): one job in, one finished result out.
// Named "job", not "task": /v1/tasks in the core is the A2A task lifecycle (quote, authorize, deliver,
// settle), a different thing. A job is one capability run with a finished result.
// A job is a named unit of work: a capability the caller wants run plus its input. The service resolves
// the capability in the live catalogue, runs it through the core's execution path (same policy, same
// trust checks, same evidence trail as any other execution) and hands back one finished record with the
// result and a terminal status. Nothing here executes project code itself, and nothing is mocked: when the
// core cannot run a capability the job fails with the core's own code and message.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

export class JobService {
  /**
   * @param {object} opts
   * @param {string} opts.base        core base URL, e.g. http://127.0.0.1:18080
   * @param {string} opts.orgToken    org dev token used for catalogue + execution calls
   * @param {string} [opts.dataDir]   when set, job records are written to jobs.json here
   * @param {number} [opts.waitMs]    bounded wait for a job to finish (default 60s)
   */
  constructor({ base, orgToken, dataDir = null, waitMs = 60_000, pollMs = 500 }) {
    if (!base || !orgToken) throw new Error('JobService needs base and orgToken');
    this.base = base.replace(/\/$/, '');
    this.orgToken = orgToken;
    this.waitMs = waitMs;
    this.pollMs = pollMs;
    this.jobs = new Map();
    this.dataDir = dataDir;
    if (dataDir) {
      fs.mkdirSync(dataDir, { recursive: true });
      const file = path.join(dataDir, 'jobs.json');
      if (fs.existsSync(file)) {
        for (const j of JSON.parse(fs.readFileSync(file, 'utf8'))) this.jobs.set(j.job_id, j);
      }
    }
  }

  async #call(method, p, body, headers = {}) {
    const r = await fetch(`${this.base}${p}`, {
      method,
      headers: { authorization: `Bearer ${this.orgToken}`, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
    return { status: r.status, json, text };
  }

  #save() {
    if (!this.dataDir) return;
    fs.writeFileSync(path.join(this.dataDir, 'jobs.json'), JSON.stringify([...this.jobs.values()], null, 2));
  }

  get(jobId) {
    return this.jobs.get(jobId) || null;
  }

  list(limit = 20) {
    return [...this.jobs.values()].slice(-Math.min(Math.max(limit, 1), 100)).reverse();
  }

  /** Resolve a capability by key (preferred) or id, in the caller's own catalogue. */
  async resolve(capability) {
    if (typeof capability !== 'string' || !capability.trim()) {
      return { error: { status: 400, code: 'BAD_FIELD', message: '`capability` must be a capability key or id' } };
    }
    const keyed = await this.#call('GET', `/v1/capabilities?key=${encodeURIComponent(capability)}`);
    if (keyed.status === 200 && Array.isArray(keyed.json?.items) && keyed.json.items.length) {
      return { cap: keyed.json.items[0] };
    }
    if (/^[0-9a-f-]{36}$/i.test(capability)) {
      const byId = await this.#call('GET', `/v1/capabilities/${capability}`);
      if (byId.status === 200) return { cap: byId.json };
    }
    return { error: { status: 404, code: 'CAPABILITY_NOT_FOUND', message: `no capability "${capability}" in this catalogue` } };
  }

  /**
   * Run one job to a terminal state, bounded by waitMs.
   * Returns { status, job, refusal? } where status is the HTTP status the surface should answer with.
   */
  async run({ goal = null, capability, input = {}, timeout_seconds, job_id: jobId = null, idempotency_key = null }) {
    const resolved = await this.resolve(capability);
    if (resolved.error) return { status: resolved.error.status, error: resolved.error };

    const cap = resolved.cap;
    const id = jobId || randomUUID();
    const existing = this.jobs.get(id);
    if (existing) return { status: 200, job: existing };

    const job = {
      job_id: id,
      goal,
      capability: { id: cap.id, key: cap.key, version: cap.version ?? null, commit_sha: cap.commit_sha ?? null, trust: cap.evidence_level ?? cap.trust_level ?? null },
      status: 'running',
      created_at: new Date().toISOString(),
      finished_at: null,
      execution_id: null,
      runtime: null,
      result: null,
      error: null,
    };
    this.jobs.set(id, job);

    // One idempotency key per job: a retry of the same job can never run the work twice.
    const key = idempotency_key || `job-${id}`;
    const body = { input, ...(timeout_seconds ? { timeout_seconds } : {}) };
    const created = await this.#call('POST', `/v1/capabilities/${cap.id}/executions`, body, { 'idempotency-key': key });
    if (created.status !== 201 && created.status !== 200) {
      job.status = 'failed';
      job.finished_at = new Date().toISOString();
      job.error = created.json?.code ? { code: created.json.code, message: created.json.message || created.text.slice(0, 400) } : { code: 'EXECUTION_REFUSED', message: created.text.slice(0, 400) };
      this.#save();
      // A refusal is answered as a refusal, and the job row keeps the record for the audit trail.
      return { status: created.status, job, refusal: job.error };
    }

    job.execution_id = created.json.execution_id;
    job.status = created.json.status || 'queued';
    job.runtime = created.json.runtime ?? null;

    const deadline = Date.now() + this.waitMs;
    let last = created.json;
    while (!TERMINAL.has(job.status) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollMs));
      const got = await this.#call('GET', `/v1/executions/${job.execution_id}`);
      if (got.status !== 200) {
        job.status = 'failed';
        job.error = { code: 'EXECUTION_READ_FAILED', message: got.text.slice(0, 400) };
        break;
      }
      last = got.json;
      job.status = last.status;
      job.runtime = last.runtime ?? job.runtime;
    }

    if (!TERMINAL.has(job.status)) {
      // Honest timeout: the job is still running at the core; report it, do not pretend it finished.
      job.finished_at = null;
      this.#save();
      return { status: 202, job };
    }

    job.finished_at = new Date().toISOString();
    if (job.status === 'succeeded') {
      job.result = last.result ?? null;
    } else {
      job.error = last.error ? { code: last.error.code || 'EXECUTION_FAILED', message: last.error.message || JSON.stringify(last.error).slice(0, 400) } : { code: 'EXECUTION_FAILED', message: `execution ended ${job.status}` };
    }
    this.#save();
    return { status: job.status === 'succeeded' ? 201 : 200, job };
  }
}
