// Runtime backend: GitHub Actions (first runner, ADR direction 2026-12-01). Runs a capability of a repository at an exact commit.
// Mechanism: create a commit (parent = pinned SHA) that adds .nexus-run/request.json, push it as branch cap/<execution_id>,
// wait for the capability-run workflow, download the result artifact, delete the branch. No secrets reach the workflow.
// Contract: provision/prepare/execute/inspect/collect/cleanup are the steps below; cancel = delete the branch + cancel the run.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const API = 'https://api.github.com';
export class ActionsRuntime {
  constructor({ owner, repo, token, pollMs = 4000, timeoutMs = 180000 }) { Object.assign(this, { owner, repo, token, pollMs, timeoutMs }); }
  async gh(method, p, body, raw) {
    const r = await fetch(API + p, { method, redirect: raw ? 'manual' : 'follow', headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'nexus-gateway', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (raw) return r;
    const text = await r.text();
    if (!r.ok && !(method === 'DELETE' && r.status === 422)) throw new Error(`GitHub ${method} ${p} -> ${r.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  }
  async execute({ executionId, capability, commitSha, input }) {
    const t0 = Date.now(); const R = `/repos/${this.owner}/${this.repo}`; const branch = `cap/${executionId}`;
    const events = [];
    const ev = (name) => events.push({ name, at: new Date().toISOString() });
    ev('provision');
    const base = await this.gh('GET', `${R}/git/commits/${commitSha}`);
    const blob = await this.gh('POST', `${R}/git/blobs`, { content: JSON.stringify({ execution_id: executionId, capability, input }), encoding: 'utf-8' });
    const tree = await this.gh('POST', `${R}/git/trees`, { base_tree: base.tree.sha, tree: [{ path: '.nexus-run/request.json', mode: '100644', type: 'blob', sha: blob.sha }] });
    const commit = await this.gh('POST', `${R}/git/commits`, { message: `nexus run ${executionId}`, tree: tree.sha, parents: [commitSha], author: { name: 'nexus-gateway', email: 'nexus-gateway@users.noreply.github.com', date: new Date().toISOString() } });
    ev('prepare');
    try {
      await this.gh('POST', `${R}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
      ev('submitted');
      let run = null;
      while (Date.now() - t0 < this.timeoutMs) {
        const rs = await this.gh('GET', `${R}/actions/runs?branch=${encodeURIComponent(branch)}&event=push&per_page=5`);
        run = (rs.workflow_runs || []).find((x) => x.head_sha === commit.sha) || null;
        if (run && run.status === 'completed') break;
        await new Promise((r) => setTimeout(r, this.pollMs));
      }
      if (!run || run.status !== 'completed') return { status: 'timeout', events, run_id: run?.id ?? null, duration_ms: Date.now() - t0 };
      ev('completed');
      if (run.conclusion !== 'success') return { status: 'failed', conclusion: run.conclusion, run_id: run.id, run_url: run.html_url, events, duration_ms: Date.now() - t0 };
      const arts = await this.gh('GET', `${R}/actions/runs/${run.id}/artifacts`);
      const a = (arts.artifacts || []).find((x) => x.name === 'result');
      if (!a) return { status: 'failed', conclusion: 'no_artifact', run_id: run.id, run_url: run.html_url, events, duration_ms: Date.now() - t0 };
      const rd = await this.gh('GET', `${R}/actions/artifacts/${a.id}/zip`, null, true);
      const loc = rd.headers.get('location');
      const zr = await fetch(loc);   // signed URL on another host: no Authorization header is sent
      const zip = Buffer.from(await zr.arrayBuffer());
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nxres-')); const zf = path.join(dir, 'r.zip'); fs.writeFileSync(zf, zip);
      const read = (n) => JSON.parse(execFileSync('unzip', ['-p', zf, n]).toString());
      const output = read('output.json'); const meta = read('meta.json');
      fs.rmSync(dir, { recursive: true, force: true });
      ev('collected');
      return { status: 'succeeded', output, meta, run_id: run.id, run_url: run.html_url, run_head_sha: run.head_sha, events, duration_ms: Date.now() - t0 };
    } finally {
      await this.gh('DELETE', `${R}/git/refs/heads/${branch}`).catch(() => {});
    }
  }
}
