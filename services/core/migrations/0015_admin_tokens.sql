-- ADR-041: several admin tokens instead of one static root token.
-- Only the sha256 of a token is stored; the plaintext is shown once, when it is minted.
-- Idempotent, so a database that already has the table starts cleanly.
CREATE TABLE IF NOT EXISTS admin_tokens (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name         text NOT NULL,
    token_sha256 text NOT NULL UNIQUE,
    scopes       text[] NOT NULL DEFAULT '{}',
    created_at   timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz,
    revoked_at   timestamptz,
    last_used_at timestamptz,
    created_by   text
);
CREATE INDEX IF NOT EXISTS admin_tokens_live ON admin_tokens (token_sha256) WHERE revoked_at IS NULL;
