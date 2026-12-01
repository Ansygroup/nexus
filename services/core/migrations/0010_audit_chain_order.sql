-- Audit chain under concurrency: the id came from the column DEFAULT (nextval evaluated BEFORE the
-- trigger's advisory lock), so two concurrent inserters could commit in the opposite id order and the
-- chain, verified by id order, looked broken (M4 load tier: 10 inverted rows). Assign the id inside the
-- trigger, under the advisory lock, so id order == chain order == commit order.
ALTER TABLE audit_logs ALTER COLUMN id DROP DEFAULT;
CREATE OR REPLACE FUNCTION audit_chain() RETURNS trigger AS $$
DECLARE p text;
BEGIN
  PERFORM pg_advisory_xact_lock(4242);
  NEW.id := nextval('audit_logs_id_seq');
  SELECT row_hash INTO p FROM audit_logs ORDER BY id DESC LIMIT 1;
  NEW.prev_hash := p;
  NEW.row_hash := encode(sha256(convert_to(coalesce(p,'') || NEW.actor_type || coalesce(NEW.actor_id,'') || NEW.action ||
                  coalesce(NEW.target,'') || NEW.details::text || NEW.at::text, 'UTF8')), 'hex');
  RETURN NEW;
END $$ LANGUAGE plpgsql;
