-- ADR-046: one container per project that stays up, instead of a 60-second job per capability run.
-- This table is the core's own record of what it created: the id Docker gave back, the state the core believes,
-- and when the project last used it. The reaper reads last_used_at; nothing else does.
--
-- Nothing here starts a container. The routes that will use this table are mounted only when
-- NEXUS_CONTAINER_LIFECYCLE=1, and that flag refuses to boot when there is no Docker daemon, the same
-- fail-closed shape as NEXUS_DOCKER_DISPATCH (ADR-025). With the flag off, no route exists and this table stays
-- empty.
CREATE TABLE project_containers (
  id            uuid PRIMARY KEY,
  project_id    uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  container_id  text NOT NULL UNIQUE,
  state         text NOT NULL CHECK (state IN ('created', 'running', 'stopped')),
  host          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  last_used_at  timestamptz NOT NULL DEFAULT now()
);
-- The reaper's query is "running and idle past the TTL"; this keeps it a range scan.
CREATE INDEX project_containers_idle ON project_containers (state, last_used_at);
-- One live container per project at a time: a second row for the same project would mean two mounts of the same
-- workspace and no single answer to "where does this project's terminal point".
CREATE UNIQUE INDEX project_containers_one_live ON project_containers (project_id) WHERE state <> 'stopped';
