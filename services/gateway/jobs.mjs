// NEXUS job surface (ADR-032): one job in, one finished result out.
// Named "job", not "task": /v1/tasks in the core is the A2A task lifecycle (quote, authorize, deliver,
// settle), a different thing. A job is one capability run with a finished result.
// A job is a named unit of work: a capability the caller wants run plus its input. The service resolves
// the capability in the live catalogue, runs it through the core's execution path (same policy, same
// trust checks, same evidence trail as any other execution) and hands back one finished record with the
// result and a terminal status. Nothing here executes project code itself, and nothing is mocked: when the
// core cannot run a capability the job fails with the core's own code and message.
import { randomUUID } from 'node:crypto';
import { routeGoal } from './goal_router.mjs';
import { fetchUrlText, findUrl } from './input_fetch.mjs';
import { executePlan, validatePlan } from './plan.mjs';
import { composePlan } from './plan_compose.mjs';
import fs from 'node:fs';
import path from 'node:path';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

// One line a person can read out of a finished result. Derived only from the result itself: scalars are
// shown as key=value, arrays as key[n]; nothing is invented and nothing is rounded into a claim.
export function summarize(capabilityKey, result) {
  if (!result || typeof result !== 'object') return `${capabilityKey} finished with no result body`;
  const parts = [];
  for (const [k, v] of Object.entries(result)) {
    if (parts.length >= 6) break;
    if (typeof v === 'string') parts.push(`${k}=${v.length > 60 ? `${v.slice(0, 57)}...` : v}`);
    else if (typeof v === 'number' || typeof v === 'boolean') parts.push(`${k}=${v}`);
    else if (Array.isArray(v)) parts.push(`${k}[${v.length}]`);
  }
  return parts.length ? `${capabilityKey} finished: ${parts.join(', ')}` : `${capabilityKey} finished with an empty result`;
}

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

  /**
   * Read one job, and if the work is still going at the core, bring the record up to date first.
   *
   * A job whose execution outlives the surface's bounded wait (a real dispatch rebuilds its tool, so it can take
   * ten minutes) used to stay `running` in this map forever, even after the core had the result: the record was
   * not wrong, it was stale, which is worse. Reading the job now asks the core and stores what it finds, so the
   * record catches up when someone looks at it.
   */
  async fetchJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job || TERMINAL.has(job.status) || !job.execution_id) return job || null;
    const got = await this.#call('GET', `/v1/executions/${job.execution_id}`);
    if (got.status !== 200) return job;                        // the record stands; a read failure changes nothing
    const ex = got.json;
    job.status = ex.status ?? job.status;
    job.runtime = ex.runtime ?? job.runtime;
    job.provider_execution_id = ex.provider_execution_id ?? job.provider_execution_id ?? null;
    if (TERMINAL.has(job.status)) {
      job.finished_at = ex.finished_at ?? new Date().toISOString();
      if (job.status === 'succeeded') {
        job.result = ex.result ?? null;
        job.error = null;
        job.summary = summarize(job.capability?.key ?? 'capability', job.result);
      } else {
        job.result = null;
        job.error = ex.error
          ? { code: ex.error.code || 'EXECUTION_FAILED', message: ex.error.message || JSON.stringify(ex.error).slice(0, 400) }
          : { code: 'EXECUTION_FAILED', message: `execution ended ${job.status}` };
      }
      this.#save();
    }
    return job;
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
   * Build the input for a capability. A caller who supplies input is never second-guessed. With no input, a
   * link in the task is fetched under the input-fetch gate and placed in the capability's own required string
   * field, and the record says what was fetched. When the schema gives no place for the text, the job fails
   * with the schema's own field names instead of guessing.
   */
  async resolveInput(cap, input, goal) {
    const supplied = input && typeof input === 'object' ? input : {};
    if (Object.keys(supplied).length) return { input: supplied, source: null };
    const url = findUrl(goal);
    if (!url) return { input: supplied, source: null };

    const fetched = await fetchUrlText(url);
    if (!fetched.ok) {
      return { error: { status: 422, code: fetched.code, message: `${fetched.reason} (${url})` } };
    }

    const props = cap.input_schema?.properties || {};
    const required = Array.isArray(cap.input_schema?.required) ? cap.input_schema.required : [];
    const stringFields = required.filter((k) => props[k]?.type === 'string');
    const target = stringFields.find((k) => /text|content|body|markdown|html|input/i.test(k)) || stringFields[0];
    if (!target) {
      return {
        error: {
          status: 422,
          code: 'INPUT_UNMAPPABLE',
          message: `fetched ${url} but ${cap.key} has no required text field to put it in; its required fields are: ${required.join(', ') || '(none)'}`,
        },
      };
    }
    const withUrl = props.url ? { url: fetched.final_url } : props.link ? { link: fetched.final_url } : {};
    return {
      input: { ...supplied, [target]: fetched.text, ...withUrl },
      source: { kind: 'url', requested_url: url, final_url: fetched.final_url, content_type: fetched.content_type, bytes: fetched.bytes, chars: fetched.text.length, field: target, hops: fetched.hops, cached: fetched.cached === true },
    };
  }

  /** The catalogue this org can see: what a goal is routed against. */
  async catalogue() {
    const r = await this.#call('GET', '/v1/capabilities');
    if (r.status !== 200 || !Array.isArray(r.json?.items)) {
      return { error: { status: 502, code: 'CATALOGUE_UNAVAILABLE', message: r.text.slice(0, 300) || `catalogue read failed (${r.status})` } };
    }
    return { items: r.json.items };
  }

  /** Route a goal to one capability in the live catalogue; a tie or a miss is answered as such. */
  async route(goal) {
    const cat = await this.catalogue();
    if (cat.error) return { error: cat.error };
    const routed = routeGoal(goal, cat.items);
    if (!routed.ok) {
      return {
        error: {
          status: routed.code === 'GOAL_AMBIGUOUS' ? 409 : 422,
          code: routed.code,
          message: routed.message,
          candidates: routed.candidates,
        },
      };
    }
    const full = cat.items.find((c) => c.key === routed.chosen.key);
    return {
      cap: full,
      routing: {
        source: 'goal',
        chosen: routed.chosen.key,
        score: routed.chosen.score,
        matched_terms: routed.chosen.matched_terms,
        evidence_level: routed.chosen.evidence_level,
        runnable: routed.chosen.runnable,
        locally_proved: routed.chosen.locally_proved === true,
        warning: routed.warning ?? null,
        candidates: routed.candidates,
      },
    };
  }

  /**
   * One capability run through the core's execution path, bounded by waitMs.
   * Returns { status, execution_id, runtime, result, error } and never throws on a refusal.
   */
  async executeCapability(cap, input, { timeoutSeconds = null, idempotencyKey = null } = {}) {
    const body = { input, ...(timeoutSeconds ? { timeout_seconds: timeoutSeconds } : {}) };
    const created = await this.#call('POST', `/v1/capabilities/${cap.id}/executions`, body, { 'idempotency-key': idempotencyKey || `exec-${randomUUID()}` });
    if (created.status !== 201 && created.status !== 200) {
      return {
        status: 'failed',
        execution_id: null,
        runtime: null,
        result: null,
        error: created.json?.code
          ? { code: created.json.code, message: created.json.message || created.text.slice(0, 400) }
          : { code: 'EXECUTION_REFUSED', message: created.text.slice(0, 400) },
      };
    }
    let status = created.json.status || 'queued';
    let runtime = created.json.runtime ?? null;
    const deadline = Date.now() + this.waitMs;
    let last = created.json;
    while (!TERMINAL.has(status) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollMs));
      const got = await this.#call('GET', `/v1/executions/${created.json.execution_id}`);
      if (got.status !== 200) {
        return { status: 'failed', execution_id: created.json.execution_id, runtime, result: null, error: { code: 'EXECUTION_READ_FAILED', message: got.text.slice(0, 400) } };
      }
      last = got.json;
      status = last.status;
      runtime = last.runtime ?? runtime;
    }
    if (!TERMINAL.has(status)) {
      // Still running at the core: report that, do not pretend it finished.
      return { status: 'running', execution_id: created.json.execution_id, runtime, result: null, error: null, timed_out: true };
    }
    return {
      status,
      execution_id: created.json.execution_id,
      runtime,
      provider_execution_id: created.json.provider_execution_id ?? last.provider_execution_id ?? null,
      result: status === 'succeeded' ? last.result ?? null : null,
      error: status === 'succeeded' ? null
        : last.error ? { code: last.error.code || 'EXECUTION_FAILED', message: last.error.message || JSON.stringify(last.error).slice(0, 400) }
          : { code: 'EXECUTION_FAILED', message: `execution ended ${status}` },
    };
  }

  /**
   * Compose a plan for a goal and run it (ADR-035 §5): "no single capability can take this task, is there a short
   * chain that can?" The chain is validated before it runs, and the reason it was built is kept on the job.
   */
  async runComposed({ goal, input, timeout_seconds, jobId = null }) {
    const cat = await this.catalogue();
    if (cat.error) return { status: cat.error.status, error: cat.error };

    let taskInput = input && typeof input === 'object' ? { ...input } : {};
    let inputSource = null;
    const url = Object.keys(taskInput).length ? null : findUrl(goal);
    if (url) {
      const fetched = await fetchUrlText(url);
      if (!fetched.ok) return { status: 422, error: { code: fetched.code, message: `${fetched.reason} (${url})` } };
      taskInput = { ...taskInput, text: fetched.text, url: fetched.final_url };
      inputSource = { kind: 'url', requested_url: url, final_url: fetched.final_url, content_type: fetched.content_type, bytes: fetched.bytes, chars: fetched.text.length, field: 'text', hops: fetched.hops, attempts: fetched.attempts ?? 1, cached: fetched.cached === true };
    }

    const composed = composePlan(goal, cat.items, {
      available: Object.keys(taskInput),
      validate: (steps) => validatePlan(steps, { catalogue: cat.items }),
    });
    if (!composed.ok) {
      return {
        status: composed.code === 'GOAL_AMBIGUOUS' ? 409 : 422,
        error: {
          code: composed.code,
          message: composed.reason,
          candidates: composed.candidates ?? [],
          attempts: composed.attempts ?? [],
        },
      };
    }

    const out = await this.runPlan({ goal, plan: composed.steps, input: taskInput, timeout_seconds, jobId });
    if (out.job) {
      out.job.composed = true;
      out.job.composition = composed.why;
      if (inputSource && !out.job.input_source) out.job.input_source = inputSource;
      this.#save();
    }
    return out;
  }

  /**
   * Run a plan: validate it against the live catalogue first, then run the steps in dependency order.
   * A plan that cannot work is refused before any execution is created.
   */
  async runPlan({ goal, plan, input, timeout_seconds, jobId = null }) {
    const cat = await this.catalogue();
    if (cat.error) return { status: cat.error.status, error: cat.error };
    const checked = validatePlan(plan, { catalogue: cat.items });
    if (!checked.ok) {
      return { status: 422, error: { code: 'PLAN_INVALID', message: `${checked.errors.length} problem(s) in the plan`, errors: checked.errors } };
    }

    // The job's own input is what a step reaches as {"$ref":"$task.<field>"}; a link in the task is fetched
    // once, under the ADR-034 gate, and offered as $task.text.
    let taskInput = input && typeof input === 'object' ? { ...input } : {};
    let inputSource = null;
    const url = Object.keys(taskInput).length ? null : findUrl(goal);
    if (url) {
      const fetched = await fetchUrlText(url);
      if (!fetched.ok) return { status: 422, error: { code: fetched.code, message: `${fetched.reason} (${url})` } };
      taskInput = { ...taskInput, text: fetched.text, url: fetched.final_url };
      inputSource = { kind: 'url', requested_url: url, final_url: fetched.final_url, content_type: fetched.content_type, bytes: fetched.bytes, chars: fetched.text.length, field: 'text', hops: fetched.hops, attempts: fetched.attempts ?? 1, cached: fetched.cached === true };
    }

    const id = jobId || randomUUID();
    const existing = this.jobs.get(id);
    if (existing) return { status: 200, job: existing };

    const byKey = new Map(cat.items.map((c) => [c.key, c]));
    const job = {
      job_id: id,
      goal,
      kind: 'plan',
      capability: null,
      steps_planned: checked.steps.map((s) => ({ id: s.id, capability: s.capability })),
      // Evidence levels below the floor are reported on the job, not used to refuse the plan.
      warnings: checked.warnings ?? [],
      status: 'running',
      routing: null,
      input_source: inputSource,
      created_at: new Date().toISOString(),
      finished_at: null,
      execution_id: null,
      runtime: null,
      // The provider's own id for the run that did the work (a GitHub Actions run id for the dispatch
      // adapter). Without it a reader cannot go and look at what ran, so it is on the record, not only in a log.
      provider_execution_id: null,
      result: null,
      steps: [],
      error: null,
    };
    this.jobs.set(id, job);

    const outcome = await executePlan(
      { steps: checked.steps, layers: checked.layers, deps: checked.deps, taskInput },
      (step, resolvedInput) => this.executeCapability(byKey.get(step.capability), resolvedInput, {
        timeoutSeconds: timeout_seconds,
        idempotencyKey: `job-${id}-${step.id}`,
      }),
    );

    job.finished_at = new Date().toISOString();
    job.steps = outcome.steps;
    job.status = outcome.status === 'succeeded' ? 'succeeded' : 'failed';
    job.execution_id = outcome.steps.find((s) => s.execution_id)?.execution_id ?? null;
    job.runtime = outcome.steps.find((s) => s.runtime)?.runtime ?? null;
    if (job.status === 'succeeded') {
      job.result = outcome.result;
      const last = outcome.steps[outcome.steps.length - 1];
      job.summary = `${outcome.steps.length}/${outcome.steps.length} steps finished; ${summarize(last.capability, last.result)}`;
    } else {
      const failed = outcome.steps.find((s) => s.id === outcome.failed_step) || {};
      job.error = {
        code: failed.error?.code || 'PLAN_FAILED',
        message: `step "${outcome.failed_step}" did not succeed: ${failed.error?.message || 'no detail'}`,
        step: outcome.failed_step ?? null,
      };
    }
    this.#save();
    return { status: job.status === 'succeeded' ? 201 : 200, job };
  }

  /**
   * Run one job to a terminal state, bounded by waitMs.
   * Returns { status, job, refusal? } where status is the HTTP status the surface should answer with.
   */
  async run({ goal = null, capability, plan = null, input = {}, timeout_seconds, job_id: jobId = null, idempotency_key = null }) {
    // A plan is a task over several capabilities; it is validated before anything runs.
    if (Array.isArray(plan) && plan.length) return this.runPlan({ goal, plan, input, timeout_seconds, jobId });
    // "auto" asks the surface to compose a plan from the goal instead of running one capability.
    if (plan === 'auto') {
      if (!(typeof goal === 'string' && goal.trim())) {
        return { status: 400, error: { code: 'BAD_FIELD', message: '`plan: "auto"` needs a `goal` to compose from' } };
      }
      return this.runComposed({ goal, input, timeout_seconds, jobId });
    }
    // Otherwise: either the caller names a capability, or the surface routes the goal to one.
    const explicit = typeof capability === 'string' && capability.trim();
    if (!explicit && !(typeof goal === 'string' && goal.trim())) {
      return { status: 400, error: { code: 'BAD_FIELD', message: 'one of `capability` or `goal` is required' } };
    }
    // Where the caller's wait goes, measured at the three seams of one job. No behavior change: the numbers are
    // reported next to the job so a report can name the biggest component instead of guessing at it.
    const tResolve = Date.now();
    const resolved = explicit ? await this.resolve(capability) : await this.route(goal);
    const resolveMs = Date.now() - tResolve;
    if (resolved.error) return { status: resolved.error.status, error: resolved.error };

    const cap = resolved.cap;

    const prepared = await this.resolveInput(cap, input, goal);
    if (prepared.error) return { status: prepared.error.status, error: prepared.error };
    const jobInput = prepared.input;

    const id = jobId || randomUUID();
    const existing = this.jobs.get(id);
    if (existing) return { status: 200, job: existing };

    const job = {
      job_id: id,
      goal,
      capability: { id: cap.id, key: cap.key, version: cap.version ?? null, commit_sha: cap.commit_sha ?? null, trust: cap.evidence_level ?? cap.trust_level ?? null },
      status: 'running',
      // How the capability was chosen: null when the caller named it, otherwise the goal routing evidence.
      routing: resolved.routing ?? null,
      // Anything a reader of the result must know next to the result itself, not only in a log.
      warnings: resolved.routing?.warning ? [resolved.routing.warning] : [],
      // Where the input came from: null when the caller supplied it, otherwise what was fetched and where.
      input_source: prepared.source,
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
    const body = { input: jobInput, ...(timeout_seconds ? { timeout_seconds } : {}) };
    const tPost = Date.now();
    const created = await this.#call('POST', `/v1/capabilities/${cap.id}/executions`, body, { 'idempotency-key': key });
    const postMs = Date.now() - tPost;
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
    job.provider_execution_id = created.json.provider_execution_id ?? null;

    const deadline = Date.now() + this.waitMs;
    let last = created.json;
    const tPoll = Date.now();
    let polls = 0;
    while (!TERMINAL.has(job.status) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollMs));
      polls++;
      const got = await this.#call('GET', `/v1/executions/${job.execution_id}`);
      if (got.status !== 200) {
        job.status = 'failed';
        job.error = { code: 'EXECUTION_READ_FAILED', message: got.text.slice(0, 400) };
        break;
      }
      last = got.json;
      job.status = last.status;
      job.runtime = last.runtime ?? job.runtime;
      job.provider_execution_id = last.provider_execution_id ?? job.provider_execution_id;
    }

    // The seams, named: resolve = goal routing over the catalogue; post = the core's execution call, which
    // includes the adapter's run; poll = reading the record back.
    job.timings = { resolve_ms: resolveMs, post_ms: postMs, poll_ms: Date.now() - tPoll, polls };
    if (!TERMINAL.has(job.status)) {
      // Honest timeout: the job is still running at the core; report it, do not pretend it finished.
      job.finished_at = null;
      this.#save();
      return { status: 202, job };
    }

    job.finished_at = new Date().toISOString();
    if (job.status === 'succeeded') {
      job.result = last.result ?? null;
      // A finished result a person can read: the named capability plus the result's own scalar fields.
      job.summary = summarize(job.capability.key, job.result);
    } else {
      job.error = last.error ? { code: last.error.code || 'EXECUTION_FAILED', message: last.error.message || JSON.stringify(last.error).slice(0, 400) } : { code: 'EXECUTION_FAILED', message: `execution ended ${job.status}` };
    }
    this.#save();
    return { status: job.status === 'succeeded' ? 201 : 200, job };
  }
}
