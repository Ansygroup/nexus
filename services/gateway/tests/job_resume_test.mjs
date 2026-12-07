// A job whose execution outlives the surface's bounded wait must not stay `running` forever (2026-12-07).
// A real dispatch rebuilds its tool on a fresh runner, so ten minutes is normal; the record used to be written
// once and never brought up to date, which reads as "still working" long after the core had the answer.
// No network: a local server stands in for the core's GET /v1/executions.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { JobService } from '../jobs.mjs';

const EXEC_ID = '11111111-2222-3333-4444-555555555555';
const JOB_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

/** A core that answers one execution read, and counts how many times it was asked. */
const fakeCore = (body) => {
  const state = { hits: 0 };
  state.server = http.createServer((req, res) => {
    state.hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  return new Promise((resolve) => {
    state.server.listen(0, '127.0.0.1', () => {
      state.base = `http://127.0.0.1:${state.server.address().port}`;
      resolve(state);
    });
  });
};

const seed = (svc, status = 'running') => {
  svc.jobs.set(JOB_ID, {
    job_id: JOB_ID,
    goal: 'search the sandbox corpus for hello',
    capability: { id: 'cap-1', key: 'text.search', version: null, commit_sha: null, trust: 'executed' },
    status,
    routing: { source: 'goal', chosen: 'text.search', score: 0.7 },
    execution_id: EXEC_ID,
    runtime: 'github_actions',
    provider_execution_id: '47813686834',
    result: null,
    finished_at: null,
    error: null,
  });
};

test('reading a running job brings the record up to date from the core, with the provider run id and the result', async () => {
  const core = await fakeCore({
    status: 'succeeded',
    runtime: 'github_actions',
    provider_execution_id: '47813686834',
    finished_at: '2026-12-07T12:00:00Z',
    result: { match_count: 3, files_with_matches: 2, commit_sha: 'a'.repeat(40), version: 'ripgrep 14.1.1' },
  });
  try {
    const svc = new JobService({ base: core.base, orgToken: 't' });
    seed(svc);
    // Before the read: the record says running, which is what a person would see.
    assert.equal(svc.get(JOB_ID).status, 'running');
    const job = await svc.fetchJob(JOB_ID);
    assert.equal(core.hits, 1, 'the core must be asked exactly once');
    assert.equal(job.status, 'succeeded');
    assert.equal(job.provider_execution_id, '47813686834');
    assert.equal(job.result.match_count, 3);
    assert.equal(job.finished_at, '2026-12-07T12:00:00Z');
    assert.match(job.summary, /text\.search finished/);
    assert.match(job.summary, /matches=3|match_count=3|files=2/);
  } finally { core.server.close(); }
});

test('a finished job is not read again: the record is the answer once it is terminal', async () => {
  const core = await fakeCore({ status: 'succeeded', result: { match_count: 1 } });
  try {
    const svc = new JobService({ base: core.base, orgToken: 't' });
    seed(svc, 'succeeded');
    svc.get(JOB_ID).result = { match_count: 9 };
    const job = await svc.fetchJob(JOB_ID);
    assert.equal(core.hits, 0, 'a terminal record must not cost a core call');
    assert.equal(job.result.match_count, 9);
  } finally { core.server.close(); }
});

test('a failed execution becomes a failed job with the core\'s error, not a silent running row', async () => {
  const core = await fakeCore({ status: 'failed', error: { code: 'DISPATCH_FAILED', message: 'run did not answer' } });
  try {
    const svc = new JobService({ base: core.base, orgToken: 't' });
    seed(svc);
    const job = await svc.fetchJob(JOB_ID);
    assert.equal(job.status, 'failed');
    assert.equal(job.error.code, 'DISPATCH_FAILED');
    assert.equal(job.result, null);
  } finally { core.server.close(); }
});

test('negative control: without the refresh the same record still reads running', async () => {
  const core = await fakeCore({ status: 'succeeded', result: { match_count: 3 } });
  try {
    const svc = new JobService({ base: core.base, orgToken: 't' });
    seed(svc);
    // This is exactly what the route did before fetchJob existed.
    const stale = svc.get(JOB_ID);
    assert.equal(stale.status, 'running');
    assert.equal(stale.result, null);
    assert.equal(core.hits, 0);
  } finally { core.server.close(); }
});
