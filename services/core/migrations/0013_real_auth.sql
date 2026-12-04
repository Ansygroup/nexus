-- ADR-037: real accounts and API keys. Additive only; safe on a database that already holds data.
--
-- organizations stays the tenant. A user is a person inside one tenant. org_tokens becomes a
-- proper API-key table (label / prefix / last use / revoke) instead of a bare hash, so a key can
-- be listed, named, rotated and revoked. Existing rows keep working: every new column is
-- nullable or defaulted, and no row is rewritten in a way that changes its meaning.

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organizations(id),
  email         text NOT NULL CHECK (length(email) BETWEEN 3 AND 320 AND email LIKE '%_@_%'),
  -- PBKDF2-HMAC-SHA256. hex-encoded, never plaintext, never reversible.
  password_hash text NOT NULL CHECK (password_hash ~ '^[0-9a-f]{64}$'),
  salt          text NOT NULL CHECK (salt ~ '^[0-9a-f]{32}$'),
  iterations    integer NOT NULL CHECK (iterations BETWEEN 100000 AND 2000000),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

-- One person, one account: the email is unique across the whole product (case-insensitively), because
-- login takes an email and nothing else. A per-tenant index would make the same email ambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users (lower(email));
CREATE INDEX IF NOT EXISTS users_org_idx ON users (org_id);

ALTER TABLE org_tokens ADD COLUMN IF NOT EXISTS id           uuid;
ALTER TABLE org_tokens ADD COLUMN IF NOT EXISTS label        text;
ALTER TABLE org_tokens ADD COLUMN IF NOT EXISTS prefix       text;
ALTER TABLE org_tokens ADD COLUMN IF NOT EXISTS user_id      uuid REFERENCES users(id);
ALTER TABLE org_tokens ADD COLUMN IF NOT EXISTS last_used_at timestamptz;
ALTER TABLE org_tokens ADD COLUMN IF NOT EXISTS revoked_at   timestamptz;

-- Backfill: rows created before this migration are sandbox tokens with no user and no label.
UPDATE org_tokens SET id = gen_random_uuid() WHERE id IS NULL;
UPDATE org_tokens SET label = 'sandbox dev_token' WHERE label IS NULL;
ALTER TABLE org_tokens ALTER COLUMN id SET NOT NULL;
ALTER TABLE org_tokens ALTER COLUMN id SET DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX IF NOT EXISTS org_tokens_id_key ON org_tokens (id);
CREATE INDEX IF NOT EXISTS org_tokens_org_idx ON org_tokens (org_id);

-- Every migration here re-runs on each start (no tracking table), so constraints are added only when
-- absent. ADD CONSTRAINT has no IF NOT EXISTS, hence the DO blocks.
-- A stored key is a hash; the prefix is the only human-visible part. Both must agree on shape.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'org_tokens_prefix_shape') THEN
    ALTER TABLE org_tokens ADD CONSTRAINT org_tokens_prefix_shape
      CHECK (prefix IS NULL OR prefix ~ '^nx_[A-Za-z0-9_-]{9}$');
  END IF;
END $$;

-- Revoked keys are kept for the audit trail, so revoked_at must not precede creation.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'org_tokens_revoked_after_created') THEN
    ALTER TABLE org_tokens ADD CONSTRAINT org_tokens_revoked_after_created
      CHECK (revoked_at IS NULL OR revoked_at >= created_at);
  END IF;
END $$;
