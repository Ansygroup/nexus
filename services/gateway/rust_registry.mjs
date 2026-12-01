// One-way mirror: gateway registry -> Rust/Postgres core (/v1/projects + /analyze with a caller-supplied manifest).
// The core stays the source of truth for tenancy, audit and its own validator; the gateway stays the source of truth for
// run evidence (Actions runs). The core validates every mirrored manifest with its own rules, so a manifest the core would reject
// never reaches its catalogue. Nothing is fetched or executed by either side.
export class RustRegistry {
  constructor({ base, orgToken }) { this.base = base; this.token = orgToken; }
  async call(method, path, body) {
    const r = await fetch(this.base + path, { method, headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', 'idempotency-key': 'gw-' + crypto.randomUUID() }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: r.status, json, text };
  }
  // group gateway capabilities by (repo, commit) and mirror each group as one project version
  async sync(gw) {
    const groups = {};
    for (const c of Object.values(gw.reg.capabilities)) (groups[`${c.repo}@${c.commit_sha}`] ||= []).push(c);
    const results = [];
    for (const [k, caps] of Object.entries(groups)) {
      const [repo, sha] = k.split('@'); const name = repo.split('/')[1].toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 63);
      let p = (await this.call('GET', '/v1/projects')).json?.items?.find((x) => x.name === name && x.source?.repo === repo);
      if (!p) { const cr = await this.call('POST', '/v1/projects', { name, source: { kind: 'github', repo, commit_sha: sha } }); if (cr.status !== 201) { results.push({ repo, sha, ok: false, step: 'project', status: cr.status, error: cr.text.slice(0, 300) }); continue; } p = cr.json; }
      const manifest = { manifest_version: '1', project: name, commit_sha: sha, license: 'UNLICENSED', capabilities: caps.map((c) => ({ key: c.key, description: c.description, input_schema: c.input_schema, output_schema: c.output_schema, runtime: c.runtime, permissions: c.permissions, execution_policy: c.execution_policy, entrypoint: c.entrypoint })) };
      const an = await this.call('POST', `/v1/projects/${p.id}/analyze`, { commit_sha: sha, manifest, visibility: 'private' });
      const already = an.status === 409 && (an.json?.code || an.json?.error?.code) === 'VERSION_EXISTS';
      results.push({ repo, sha, ok: an.status === 201 || already, status: an.status, already_synced: already, project_id: p.id, capabilities: an.json?.capabilities?.map((c) => c.key), error: an.status === 201 || already ? null : an.text.slice(0, 400) });
    }
    return results;
  }
  async list() { return (await this.call('GET', '/v1/capabilities')).json?.items ?? []; }
}
