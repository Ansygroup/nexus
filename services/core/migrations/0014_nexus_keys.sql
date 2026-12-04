-- ADR-039: the receipt key chain. Public material and attestations only: a private key never lands here.
-- Idempotent, like the later migrations: a database that already holds the table must not fail to start.
CREATE TABLE IF NOT EXISTS nexus_keys (
  kid         text PRIMARY KEY,
  alg         text NOT NULL DEFAULT 'EdDSA',
  public_jwk  jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  retired_at  timestamptz,
  attestation jsonb
);
CREATE INDEX IF NOT EXISTS nexus_keys_created_idx ON nexus_keys(created_at);

-- Rows are never deleted and only retired_at (plus a first attestation) may change: a key stops signing,
-- it never stops verifying. Anything else would be a rewrite of history.
CREATE OR REPLACE FUNCTION nexus_keys_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'nexus_keys is append-only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.kid <> OLD.kid OR NEW.public_jwk <> OLD.public_jwk OR NEW.created_at <> OLD.created_at
     OR (OLD.attestation IS NOT NULL AND NEW.attestation IS DISTINCT FROM OLD.attestation) THEN
    RAISE EXCEPTION 'nexus_keys: only retired_at and a first attestation may change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS nexus_keys_guard ON nexus_keys;
CREATE TRIGGER nexus_keys_guard BEFORE UPDATE OR DELETE ON nexus_keys FOR EACH ROW EXECUTE FUNCTION nexus_keys_guard();
