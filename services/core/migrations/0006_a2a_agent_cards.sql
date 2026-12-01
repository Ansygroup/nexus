-- NEXUS Phase 1: A2A Agent Card import/export through the DB (T-A2A-1, mapping per phase0 05 section 6).
-- An imported card becomes a DRAFT agent profile (pending_verification); the raw card is kept for lossless export.
CREATE TABLE a2a_agent_cards (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organizations(id),
  name          text NOT NULL,
  description   text NOT NULL,
  version       text NOT NULL,
  provider_org  text,
  endpoints     jsonb NOT NULL,        -- mapped: [{protocol:"a2a", url, binding, version}]
  skills        jsonb NOT NULL,        -- mapped: [{key, name, description, tags}]
  offer         jsonb NOT NULL DEFAULT '{}',  -- urn:nexus:ext:offer:v0 params ({} when absent)
  raw_card      jsonb NOT NULL,        -- the original card, for lossless export
  card_hash     text NOT NULL,         -- sha256 of the canonical raw card (per-org dedup)
  status        text NOT NULL DEFAULT 'pending_verification' CHECK (status IN ('pending_verification','active','rejected')),
  imported_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, card_hash)
);
CREATE INDEX a2a_agent_cards_org_idx ON a2a_agent_cards(org_id);
