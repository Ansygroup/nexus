-- NEXUS capability layer (blueprint adopted by the owner 2026-12-01; ADR-016..018). Additive only.
-- Reuses organizations (= tenants), org_tokens (= api keys), audit_logs (= audit events) and idempotency_keys.
-- Round 1 runs the MOCK runtime only; no third-party code is executed and no repository is fetched.

CREATE TABLE projects (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organizations(id),
  name         text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9._-]{1,62}$'),
  source_kind  text NOT NULL CHECK (source_kind IN ('github','local_fixture')),
  repo         text CHECK (repo IS NULL OR repo ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
  fixture      text CHECK (fixture IS NULL OR fixture ~ '^[a-z0-9_-]+\.json$'),
  commit_sha   text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  trust_level  text NOT NULL DEFAULT 'untrusted' CHECK (trust_level IN ('untrusted','reviewed')),
  status       text NOT NULL DEFAULT 'registered' CHECK (status IN ('registered','analyzed','rejected')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name),
  CHECK ((source_kind = 'github' AND repo IS NOT NULL) OR (source_kind = 'local_fixture' AND fixture IS NOT NULL))
);

-- One row per analysed commit. Append-only: a new commit means a new version and a new manifest.
CREATE TABLE project_versions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       uuid NOT NULL REFERENCES projects(id),
  commit_sha       text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  manifest         jsonb NOT NULL,
  manifest_sha256  text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  analysis         jsonb NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, commit_sha)
);
CREATE TRIGGER project_versions_immutable BEFORE UPDATE OR DELETE ON project_versions FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE capabilities (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_version_id    uuid NOT NULL REFERENCES project_versions(id),
  org_id                uuid NOT NULL REFERENCES organizations(id),
  key                   text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  description           text NOT NULL,
  input_schema          jsonb NOT NULL,
  output_schema         jsonb NOT NULL,
  runtime_requirements  jsonb NOT NULL,
  permissions           jsonb NOT NULL,
  execution_policy      jsonb NOT NULL,
  entrypoint            jsonb NOT NULL,
  visibility            text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','public')),
  status                text NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_version_id, key)
);

-- The contract of a capability never changes after it is written; only status/visibility may move.
CREATE OR REPLACE FUNCTION capability_contract_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'capabilities are append-only'; END IF;
  IF NEW.project_version_id <> OLD.project_version_id OR NEW.org_id <> OLD.org_id OR NEW.key <> OLD.key
     OR NEW.input_schema <> OLD.input_schema OR NEW.output_schema <> OLD.output_schema
     OR NEW.runtime_requirements <> OLD.runtime_requirements OR NEW.permissions <> OLD.permissions
     OR NEW.execution_policy <> OLD.execution_policy OR NEW.entrypoint <> OLD.entrypoint THEN
    RAISE EXCEPTION 'capability contract is append-only; analyse a new commit instead';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER capabilities_contract_immutable BEFORE UPDATE OR DELETE ON capabilities FOR EACH ROW EXECUTE FUNCTION capability_contract_immutable();

-- A capability belongs to the same org as its project.
CREATE OR REPLACE FUNCTION capability_same_org() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM project_versions v JOIN projects p ON p.id = v.project_id
                 WHERE v.id = NEW.project_version_id AND p.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'capability org must match project org';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER capabilities_same_org BEFORE INSERT ON capabilities FOR EACH ROW EXECUTE FUNCTION capability_same_org();

CREATE TABLE runtime_profiles (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                   text NOT NULL UNIQUE,
  adapter                text NOT NULL CHECK (adapter IN ('mock','github_actions','container','gpu','local')),
  region                 text NOT NULL,
  gpu                    boolean NOT NULL DEFAULT false,
  vram_mb                int NOT NULL DEFAULT 0 CHECK (vram_mb >= 0),
  memory_mb              int NOT NULL CHECK (memory_mb > 0),
  max_timeout_seconds    int NOT NULL CHECK (max_timeout_seconds > 0),
  network                text NOT NULL CHECK (network IN ('none','egress_allowlist')),
  cost_micro_per_second  bigint NOT NULL CHECK (cost_micro_per_second >= 0),
  enabled                boolean NOT NULL DEFAULT false
);
-- Only the mock profile is enabled. The others exist so the router can explain why they were skipped.
INSERT INTO runtime_profiles(name, adapter, region, gpu, vram_mb, memory_mb, max_timeout_seconds, network, cost_micro_per_second, enabled) VALUES
  ('mock-local',        'mock',           'local',   false, 0,     512,   600,  'none', 10,   true),
  ('gha-standard',      'github_actions', 'us',      false, 0,     7168,  3600, 'egress_allowlist', 20, false),
  ('container-eu',      'container',      'eu',      false, 0,     2048,  3600, 'none', 15,   false),
  ('gpu-a10-us',        'gpu',            'us',      true,  24576, 32768, 3600, 'none', 400,  false),
  ('local-private',     'local',          'local',   false, 0,     4096,  3600, 'none', 0,    false);

CREATE TABLE executions (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                 uuid NOT NULL REFERENCES organizations(id),
  capability_id          uuid NOT NULL REFERENCES capabilities(id),
  runtime_profile_id     uuid REFERENCES runtime_profiles(id),
  adapter                text,
  provider_execution_id  text,
  idempotency_key        text NOT NULL,
  request_hash           text NOT NULL,
  input                  jsonb NOT NULL,
  timeout_seconds        int NOT NULL CHECK (timeout_seconds > 0),
  status                 text NOT NULL CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  result                 jsonb,
  error                  jsonb,
  usage                  jsonb,
  estimated_cost_micro   bigint NOT NULL CHECK (estimated_cost_micro >= 0),
  routing                jsonb NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, idempotency_key)
);

CREATE OR REPLACE FUNCTION enforce_execution_transition() RETURNS trigger AS $$
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF OLD.status IN ('succeeded','failed','cancelled') THEN
    RAISE EXCEPTION 'illegal execution transition % -> %', OLD.status, NEW.status;
  END IF;
  IF OLD.status = 'queued' AND NEW.status NOT IN ('running','succeeded','failed','cancelled') THEN
    RAISE EXCEPTION 'illegal execution transition % -> %', OLD.status, NEW.status;
  END IF;
  IF OLD.status = 'running' AND NEW.status NOT IN ('succeeded','failed','cancelled') THEN
    RAISE EXCEPTION 'illegal execution transition % -> %', OLD.status, NEW.status;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER executions_transition BEFORE UPDATE ON executions FOR EACH ROW EXECUTE FUNCTION enforce_execution_transition();

-- Transactional outbox (ADR-005). Consumers dedupe by id.
CREATE TABLE outbox_events (
  id              bigserial PRIMARY KEY,
  org_id          uuid,
  aggregate_type  text NOT NULL,
  aggregate_id    text NOT NULL,
  event_type      text NOT NULL,
  payload         jsonb NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now(),
  delivered_at    timestamptz
);
CREATE INDEX outbox_undelivered ON outbox_events (id) WHERE delivered_at IS NULL;
