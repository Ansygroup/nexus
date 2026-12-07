import crypto from "node:crypto";
// Canonical JSON matching the core's canon::canonical (serde_json: sorted keys, compact) — the signed envelope bytes.
export const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
// One-way mirror: gateway registry -> Rust/Postgres core (/v1/projects + /analyze with a caller-supplied manifest).
// The core stays the source of truth for tenancy, audit and its own validator; the gateway stays the source of truth for
// run evidence (Actions runs). The core validates every mirrored manifest with its own rules, so a manifest the core would reject
// never reaches its catalogue. Nothing is fetched or executed by either side.
export class RustRegistry {
  constructor({ base, orgToken, rootToken }) { this.base = base; this.token = orgToken; this.root = rootToken; }
  async call(method, path, body, asRoot = false) {
    const r = await fetch(this.base + path, { method, headers: { authorization: `Bearer ${asRoot ? this.root : this.token}`, 'content-type': 'application/json', 'idempotency-key': 'gw-' + crypto.randomUUID() }, body: body ? JSON.stringify(body) : undefined });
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
    // The core's level is the level (decision 2026-12-07): mirror back what it reports instead of keeping a second one.
    await this.applyCoreLevels(gw);
    return results;
  }
  async list() { return (await this.call('GET', '/v1/capabilities')).json?.items ?? []; }
  // Pull the core's evidence level into the gateway's own record. The gateway never computes a level; this is the
  // only path that writes one.
  async applyCoreLevels(gw) {
    const items = await this.list();
    return gw.applyCoreLevels(items.map((c) => ({ key: c.key, evidence_level: c.evidence_level })));
  }
  // Push gateway evidence the core can verify structurally. The core keeps its own rules: a level only rises with a stored evidence record.
  // `tested` is pushed as test_run (artifact = sha256 of the gateway evidence record). `executed` goes only through the signed
  // import endpoint (pushExecuted below): the core refuses unsigned executed evidence outright. The runner key may be
  // Ed25519 (OKP) or ECDSA P-256/ES256 (EC) JWK; the core accepts both so keys can rotate across algorithms.
  async pushEvidence(gw) {
    if (!this.root) throw new Error('rootToken required (sandbox root stand-in for NEXUS test runners)');
    const out = []; const items = await this.list();
    for (const it of items) {
      let c; try { c = gw.describe(it.key); } catch { continue; }
      if (c.commit_sha !== it.commit_sha) continue;
      const ev = c.evidence.find((e) => e.type === 'contract_test' && e.ok && e.pinned_commit_sha === c.commit_sha);
      if (!ev || it.evidence_level === 'tested' || it.evidence_level === 'executed') { out.push({ key: it.key, pushed: false, reason: ev ? 'already at or above tested' : 'no passing contract test in gateway' }); continue; }
      const art = crypto.createHash('sha256').update(JSON.stringify(ev)).digest('hex');
      // ADR-048: `tested` needs public proof the core can re-fetch. The gateway publishes the evidence record as
      // the artifact and passes both URLs; without them the core refuses and nothing is raised.
      const a = await this.call('POST', `/v1/sandbox/capabilities/${it.id}/evidence`, { level: 'tested', kind: 'test_run', artifact_sha256: art, run_url: ev.run_url ?? null, artifact_url: ev.artifact_url ?? null, details: { run_url: ev.run_url ?? null, artifact_url: ev.artifact_url ?? null, pinned_commit_sha: ev.pinned_commit_sha, gateway_execution_id: ev.execution_id ?? null } }, true);
      const l = a.status === 201 ? await this.call('POST', `/v1/sandbox/capabilities/${it.id}/level`, { level: 'tested' }, true) : null;
      out.push({ key: it.key, pushed: a.status === 201 && l?.status === 200, evidence_status: a.status, level_status: l?.status ?? null, error: a.status === 201 && l?.status === 200 ? null : (a.status !== 201 ? a.text : l.text).slice(0, 300) });
    }
    return out;
  }
  // Push `executed` for capabilities the gateway has really invoked, through the core's signed import endpoint.
  // The envelope {artifact_sha256, capability_id, details, level, pinned_commit_sha, run_url} is Ed25519-signed with the
  // runner key (NEXUS_RUNNER_PRIV_JWK env, a JWK JSON string; never logged, never written to a file). The core verifies
  // the signature against its configured public keys, checks the pinned commit, records the Actions run as a real
  // executions row and only then stores executed evidence. Without a signing key this is a reported no-op, not a fake.
  async pushExecuted(gw) {
    if (!this.root) throw new Error('rootToken required (sandbox root stand-in for NEXUS test runners)');
    const jwk = process.env.NEXUS_RUNNER_PRIV_JWK ? JSON.parse(process.env.NEXUS_RUNNER_PRIV_JWK) : null;
    if (!jwk) return [{ pushed: false, reason: 'no runner signing key in env (NEXUS_RUNNER_PRIV_JWK); executed evidence is not pushed without it' }];
    const key = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
    const out = []; const items = await this.list();
    for (const it of items) {
      let c; try { c = gw.describe(it.key); } catch { continue; }
      if (c.commit_sha !== it.commit_sha) continue;
      if (it.evidence_level === 'executed') { out.push({ key: it.key, pushed: false, reason: 'already executed in core' }); continue; }
      if (c.level !== 'executed') { out.push({ key: it.key, pushed: false, reason: `gateway level is ${c.level}` }); continue; }
      const ev = c.evidence.find((e) => e.type === 'invocation' && e.pinned_commit_sha === c.commit_sha && e.run_url);
      if (!ev) { out.push({ key: it.key, pushed: false, reason: 'no invocation evidence at the pinned commit' }); continue; }
      const art = crypto.createHash('sha256').update(JSON.stringify(ev)).digest('hex');
      const envelope = { artifact_sha256: art, capability_id: it.id, details: { gateway_execution_id: ev.execution_id ?? null }, level: 'executed', pinned_commit_sha: c.commit_sha, run_url: ev.run_url };
      const msgBuf = Buffer.from(canon(envelope));
      // JWS wire form by key type: Ed25519 signs directly; EC P-256 signs SHA-256 with IEEE-P1363 r||s output.
      const signature = jwk.kty === 'EC'
        ? crypto.sign('sha256', msgBuf, { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
        : crypto.sign(null, msgBuf, key).toString('base64url');
      const a = await this.call('POST', `/v1/sandbox/capabilities/${it.id}/evidence/import`, { ...envelope, signature }, true);
      const l = a.status === 201 ? await this.call('POST', `/v1/sandbox/capabilities/${it.id}/level`, { level: 'executed' }, true) : null;
      out.push({ key: it.key, pushed: a.status === 201 && l?.status === 200, import_status: a.status, level_status: l?.status ?? null, error: a.status === 201 && l?.status === 200 ? null : (a.status !== 201 ? a.text : l.text).slice(0, 300) });
    }
    return out;
  }
}
