-- NEXUS Phase 1 M1 additions (additive only; 0001 = the Phase 0 schema, unchanged).
-- Sandbox only: NXC_SANDBOX test credits, no real money, no wallets/keys held for agents.

-- Org dev tokens for the local sandbox (stand-in for OIDC sign-in later). Only the sha256 is stored.
CREATE TABLE org_tokens (
  token_sha256 text PRIMARY KEY,
  org_id       uuid NOT NULL REFERENCES organizations(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- How an endpoint was verified. 'sandbox_key_proof' = the agent signed a challenge with its registered key.
-- It proves key control only, NOT domain control; real domain proof (well_known / signed_agent_card) is still unbuilt.
ALTER TABLE agent_endpoints ADD COLUMN verify_method text
  CHECK (verify_method IS NULL OR verify_method IN ('well_known','signed_agent_card','sandbox_key_proof'));

-- Quote signature payload is stored so the contract can be re-checked later.
ALTER TABLE task_quotes ADD COLUMN signed_payload jsonb;

-- System org + system wallets with fixed ids (same ids as tests/schema_test.py).
INSERT INTO organizations(id,name,kind) VALUES ('00000000-0000-0000-0000-0000000000f1','NEXUS','nexus_system');
INSERT INTO wallets(id,org_id,kind) VALUES
 ('00000000-0000-0000-0000-00000000f001',NULL,'nexus_mint'),
 ('00000000-0000-0000-0000-00000000f002','00000000-0000-0000-0000-0000000000f1','nexus_fees');

UPDATE protocol_adapters SET phase = 'experimental' WHERE id = 'http';
