-- ADR-044: a persistent workspace per project. One row per project, created on its first container run.
-- The row is metadata only: the tree itself lives at <workspaces>/<org>/<project> and is never deleted
-- automatically - an explicit reset, or an admin sweep of a workspace idle past its TTL, removes it.
CREATE TABLE project_workspaces (
  project_id   uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  org_id       uuid NOT NULL REFERENCES organizations(id),
  quota_mb     integer NOT NULL DEFAULT 256 CHECK (quota_mb BETWEEN 1 AND 10240),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  run_count    bigint NOT NULL DEFAULT 0,
  reset_at     timestamptz
);
-- The sweep looks for idle workspaces; this keeps that a range scan, not a full table scan.
CREATE INDEX project_workspaces_idle ON project_workspaces (last_used_at);
