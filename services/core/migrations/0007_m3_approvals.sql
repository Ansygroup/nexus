-- M3: the human-approval queue (202 path). An org agent's request for a gated action creates a pending
-- approval; a root (human stand-in) decision executes or refuses it in the same audited transaction.
-- Pending approvals expire after 24h; expiry is applied lazily at decision time.
CREATE TABLE approvals (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid REFERENCES organizations(id),
  action_kind       text NOT NULL,
  action_payload    jsonb NOT NULL,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','expired')),
  requested_by_type text NOT NULL CHECK (requested_by_type IN ('agent','root')),
  requested_by      text NOT NULL,
  decided_by        text,
  decision_notes    text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  decided_at        timestamptz,
  expires_at        timestamptz NOT NULL DEFAULT now() + interval '24 hours'
);
CREATE INDEX approvals_status_created ON approvals(status, created_at DESC);
