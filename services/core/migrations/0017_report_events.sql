-- ADR-045 (digest): one row per reportable event, so the owner gets one daily message instead of one
-- message per event. Rows are kept after they are sent (notified_at) as the record of what was reported.
CREATE TABLE report_events (
  id         bigserial PRIMARY KEY,
  org_id     uuid REFERENCES organizations(id),
  kind       text NOT NULL CHECK (kind IN ('execution','approval','task','dispute')),
  subject_id text NOT NULL,
  status     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  notified_at timestamptz
);
CREATE INDEX report_events_pending ON report_events (created_at) WHERE notified_at IS NULL;
