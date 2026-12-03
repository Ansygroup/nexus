// NEXUS task surface (ADR-032): "task in, finished result out".
// A task is a named unit of work: a capability the caller wants run plus its input. The service resolves
// the capability in the live catalogue, runs it through the core's execution path (same policy, same
// trust checks, same evidence trail as any other execution) and hands back one finished record with the
// result and a terminal status. Nothing here executes project code itself, and nothing is mocked: when the
// core cannot run a capability the task fails with the core's own code and message.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

export class TaskService {
  /**
   * @param {object} opts
   * @param {string} opts.base        core base URL, e.g. http://127.0.0.1:18080
   * @param {string} opts.orgToken    org dev token used for catalogue + execution calls
   * @param {string} [opts.dataDir]   when set, finished tasks are written to tasks.json here
   * @param {number} [opts.waitMs]    bounded wait for a task to finish (default 60s)
   */
  constructor({ base, orgToken, dataDir = null, waitMs = 60_000, pollMs = 500 }) {
    if (!base || !orgToken) throw new Error('TaskService needs base and orgToken');
    this.base = base.replace(/\/$/, '');
    this.orgToken = orgToken;
    this.waitMs = waitMs;
    this.pollMs = pollMs;
    this.tasks = new Map();
    this.dataDir = dataDir;
    if (dataDir) {
      fs.mkdirSync(dataDir, { recursive: true });
      const file = path.join(dataDir, 'tasks.json');
      if (fs.existsSync(file)) {
        for (const t of JSON.parse(fs.readFileSync(file, 'utf8'))) this.tasks.set(t.task_id, t);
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
    fs.writeFileSync(path.join(this.dataDir, 'tasks.json'), JSON.stringify([...this.tasks.values()], null, 2));
  }

  get(taskId) {
    return this.tasks.get(taskId) || null;
  }

  list(limit = 20) {
    return [...this.tasks.values()].slice(-Math.min(Math.max(limit, 1), 100)).reverse();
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
   * Run one task to a terminal state, bounded by waitMs.
   * Returns { status, task } where status is the HTTP status the surface should answer with.
   */
  async run({ goal = null, capability, input = {}, timeout_seconds, task_id: taskId = null, idempotency_key = null }) {
    const resolved = await this.resolve(capability);
    if (resolved.error) return { status: resolved.error.status, error: resolved.error };

    const cap = resolved.cap;
    const id = taskId || randomUUID();
    const existing = this.tasks.get(id);
    if (existing) return { status: 200, task: existing };

    const task = {
      task_id: id,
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
    this.tasks.set(id, task);

    // One idempotency key per task: a retry of the same task can never run the work twice.
    const key = idempotency_key || `task-${id}`;
    const body = { input, ...(timeout_seconds ? { timeout_seconds } : {}) };
    const created = await this.#call('POST', `/v1/capabilities/${cap.id}/executions`, body, { 'idempotency-key': key });
    if (created.status !== 201 && created.status !== 200) {
      task.status = 'failed';
      task.finished_at = new Date().toISOString();
      task.error = created.json?.code ? { code: created.json.code, message: created.json.message || created.text.slice(0, 400) } : { code: 'EXECUTION_REFUSED', message: created.text.slice(0, 400) };
      this.#save();
      return { status: created.status, task };
    }

    task.execution_id = created.json.execution_id;
    task.status = created.json.status || 'queued';
    task.runtime = created.json.runtime ?? null;

    const deadline = Date.now() + this.waitMs;
    let last = created.json;
    while (!TERMINAL.has(task.status) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollMs));
      const got = await this.#call('GET', `/v1/executions/${task.execution_id}`);
      if (got.status !== 200) {
        task.status = 'failed';
        task.error = { code: 'EXECUTION_READ_FAILED', message: got.text.slice(0, 400) };
        break;
      }
      last = got.json;
      task.status = last.status;
      task.runtime = last.runtime ?? task.runtime;
    }

    if (!TERMINAL.has(task.status)) {
      // Honest timeout: the task is still running at the core; report it, do not pretend it finished.
      task.finished_at = null;
      this.#save();
      return { status: 202, task };
    }

    task.finished_at = new Date().toISOString();
    if (task.status === 'succeeded') {
      task.result = last.result ?? null;
    } else {
      task.error = last.error ? { code: last.error.code || 'EXECUTION_FAILED', message: last.error.message || JSON.stringify(last.error).slice(0, 400) } : { code: 'EXECUTION_FAILED', message: `execution ended ${task.status}` };
    }
    this.#save();
    return { status: task.status === 'succeeded' ? 201 : 200, task };
  }
}
