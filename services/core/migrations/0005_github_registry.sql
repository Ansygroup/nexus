-- NEXUS v0.2: GitHub Project Registry + capability evidence levels (ADR-019, ADR-020).
-- Builds on 0004 (projects / project_versions / capabilities / executions / outbox_events). Reuses organizations,
-- audit_logs and idempotency_keys. Nothing here clones, fetches source code or runs project code.

-- ---------------------------------------------------------------- projects: provider coordinates
ALTER TABLE projects
  ADD COLUMN provider        text CHECK (provider IN ('github')),
  ADD COLUMN repo_owner      text CHECK (repo_owner ~ '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$'),
  ADD COLUMN repo_name       text CHECK (repo_name ~ '^[A-Za-z0-9._-]{1,100}$' AND repo_name NOT IN ('.', '..')),
  ADD COLUMN repo_visibility text CHECK (repo_visibility IN ('public')),   -- v0.2: public repositories only
  ADD COLUMN tracked_branch  text CHECK (length(tracked_branch) BETWEEN 1 AND 255),
  ADD COLUMN default_branch  text;
ALTER TABLE projects ADD CONSTRAINT projects_github_coords CHECK (
  provider IS NULL OR (source_kind = 'github' AND repo_owner IS NOT NULL AND repo_name IS NOT NULL
                       AND repo_visibility IS NOT NULL AND tracked_branch IS NOT NULL));
-- One registration per repository per tenant (GitHub names are case-insensitive).
CREATE UNIQUE INDEX projects_github_repo_per_org ON projects (org_id, provider, lower(repo_owner), lower(repo_name)) WHERE provider IS NOT NULL;

-- ---------------------------------------------------------------- project_versions: one row per resolved SHA
-- A version can now exist before analysis (resolved from a branch, manifest still NULL). The manifest may be
-- attached exactly once; everything else stays immutable and rows are never deleted.
ALTER TABLE project_versions ALTER COLUMN manifest DROP NOT NULL;
ALTER TABLE project_versions ALTER COLUMN manifest_sha256 DROP NOT NULL;
ALTER TABLE project_versions
  ADD COLUMN resolved_ref text,               -- e.g. refs/heads/main; NULL for versions created by analyze
  ADD COLUMN resolved_at  timestamptz;
ALTER TABLE project_versions ADD CONSTRAINT project_versions_manifest_pair CHECK ((manifest IS NULL) = (manifest_sha256 IS NULL));
DROP TRIGGER project_versions_immutable ON project_versions;
CREATE OR REPLACE FUNCTION project_version_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'project_versions are append-only'; END IF;
  IF OLD.manifest IS NULL AND NEW.manifest IS NOT NULL
     AND NEW.id = OLD.id AND NEW.project_id = OLD.project_id AND NEW.commit_sha = OLD.commit_sha
     AND NEW.created_at = OLD.created_at AND NEW.resolved_ref IS NOT DISTINCT FROM OLD.resolved_ref
     AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at THEN
    RETURN NEW;  -- the one allowed change: attach the manifest to a resolved version
  END IF;
  RAISE EXCEPTION 'project_versions are append-only (only a one-time manifest attach is allowed)';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER project_versions_guard BEFORE UPDATE OR DELETE ON project_versions FOR EACH ROW EXECUTE FUNCTION project_version_guard();

-- ---------------------------------------------------------------- analysis outbox (jobs are only queued in v0.2)
CREATE TABLE analysis_jobs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES organizations(id),
  project_id         uuid NOT NULL REFERENCES projects(id),
  project_version_id uuid NOT NULL REFERENCES project_versions(id),
  kind               text NOT NULL DEFAULT 'static_analysis' CHECK (kind IN ('static_analysis')),
  status             text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed','cancelled')),
  reason             text NOT NULL CHECK (reason IN ('registered','re_resolved','webhook')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_version_id, kind)          -- one analysis job per version: re-resolving the same SHA adds nothing
);
CREATE INDEX analysis_jobs_queue ON analysis_jobs (status, created_at);

-- ---------------------------------------------------------------- capability evidence levels (ADR-020)
-- claimed (README / owner / manifest) < detected (static code analysis) < tested (proven by tests)
-- < executed (ran successfully in an ISOLATED runtime). Never inferred from text; never raised without stored evidence.
ALTER TABLE capabilities
  ADD COLUMN evidence_level text NOT NULL DEFAULT 'claimed' CHECK (evidence_level IN ('claimed','detected','tested','executed'));

CREATE OR REPLACE FUNCTION evidence_rank(l text) RETURNS int AS $$
  SELECT CASE l WHEN 'claimed' THEN 0 WHEN 'detected' THEN 1 WHEN 'tested' THEN 2 WHEN 'executed' THEN 3 END
$$ LANGUAGE sql IMMUTABLE;

-- Runtime adapters that count as an isolated runtime for `executed` evidence. Empty in round 1: the mock runtime
-- runs NEXUS's own handlers, not project code, so it can never prove a capability runs.
CREATE TABLE isolated_adapters (
  adapter    text PRIMARY KEY CHECK (adapter IN ('github_actions','container','gpu','local')),
  approved_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE capability_evidence (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  capability_id uuid NOT NULL REFERENCES capabilities(id),
  org_id        uuid NOT NULL REFERENCES organizations(id),
  level         text NOT NULL CHECK (level IN ('detected','tested','executed')),   -- `claimed` needs no evidence
  kind          text NOT NULL CHECK (kind IN ('static_analysis','test_run','isolated_execution')),
  execution_id  uuid REFERENCES executions(id),
  artifact_sha256 text NOT NULL CHECK (artifact_sha256 ~ '^[0-9a-f]{64}$'),   -- hash of the stored report / log
  details       jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_by   text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((level = 'detected' AND kind = 'static_analysis') OR (level = 'tested' AND kind = 'test_run')
         OR (level = 'executed' AND kind = 'isolated_execution' AND execution_id IS NOT NULL))
);
CREATE TRIGGER capability_evidence_immutable BEFORE UPDATE OR DELETE ON capability_evidence FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE OR REPLACE FUNCTION capability_evidence_check() RETURNS trigger AS $$
DECLARE ok boolean;
BEGIN
  IF NEW.level = 'executed' THEN
    SELECT EXISTS (SELECT 1 FROM executions e JOIN isolated_adapters a ON a.adapter = e.adapter
                   WHERE e.id = NEW.execution_id AND e.capability_id = NEW.capability_id AND e.status = 'succeeded') INTO ok;
    IF NOT ok THEN
      RAISE EXCEPTION 'executed evidence needs a succeeded execution of this capability on an isolated runtime';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER capability_evidence_check BEFORE INSERT ON capability_evidence FOR EACH ROW EXECUTE FUNCTION capability_evidence_check();

-- New capabilities always start at `claimed`, whatever the insert says.
CREATE OR REPLACE FUNCTION capability_level_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.evidence_level <> 'claimed' THEN
      RAISE EXCEPTION 'new capabilities start at evidence level claimed';
    END IF;
    RETURN NEW;
  END IF;
  IF evidence_rank(NEW.evidence_level) > evidence_rank(OLD.evidence_level) AND NOT EXISTS (
       SELECT 1 FROM capability_evidence ce WHERE ce.capability_id = NEW.id AND ce.level = NEW.evidence_level) THEN
    RAISE EXCEPTION 'evidence level % needs a stored evidence record', NEW.evidence_level;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER capability_level_guard BEFORE INSERT OR UPDATE OF evidence_level ON capabilities FOR EACH ROW EXECUTE FUNCTION capability_level_guard();
