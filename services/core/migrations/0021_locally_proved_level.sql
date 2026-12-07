-- `locally_proved` (owner decision 2026-12-07): the capability's own built-in handler ran on THIS machine through
-- the core's mock runtime, and the core stored what it saw (script path, core version, time, output hash).
--
-- It is NOT `executed`. `executed` keeps meaning "ran in an isolated runtime, with evidence a trusted runner
-- signed", and every gate that asks for `executed` keeps asking for exactly that. This level only lets the local
-- job surface answer a goal on this machine; it can never dispatch to a real runner.
--
-- Rank: claimed < detected < tested < locally_proved < executed.

DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'capabilities'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%evidence_level%'
  LOOP EXECUTE format('ALTER TABLE capabilities DROP CONSTRAINT %I', c.conname); END LOOP;
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'capability_evidence'::regclass AND contype = 'c'
             AND (pg_get_constraintdef(oid) LIKE '%level%' OR pg_get_constraintdef(oid) LIKE '%kind%')
             -- 0019's guard also names `level`; it is not about the level list and must survive this rewrite.
             AND conname <> 'capability_evidence_public_verification'
  LOOP EXECUTE format('ALTER TABLE capability_evidence DROP CONSTRAINT %I', c.conname); END LOOP;
END $$;

ALTER TABLE capabilities ADD CONSTRAINT capabilities_evidence_level_check
  CHECK (evidence_level IN ('claimed','detected','tested','locally_proved','executed'));
ALTER TABLE capability_evidence ADD CONSTRAINT capability_evidence_level_check
  CHECK (level IN ('detected','tested','locally_proved','executed'));
ALTER TABLE capability_evidence ADD CONSTRAINT capability_evidence_kind_check
  CHECK (kind IN ('static_analysis','test_run','local_proof','isolated_execution'));
ALTER TABLE capability_evidence ADD CONSTRAINT capability_evidence_level_kind_check CHECK (
  (level = 'detected' AND kind = 'static_analysis')
  OR (level = 'tested' AND kind = 'test_run')
  OR (level = 'locally_proved' AND kind = 'local_proof' AND execution_id IS NOT NULL)
  OR (level = 'executed' AND kind = 'isolated_execution' AND execution_id IS NOT NULL));

CREATE OR REPLACE FUNCTION evidence_rank(l text) RETURNS int AS $$
  SELECT CASE l WHEN 'claimed' THEN 0 WHEN 'detected' THEN 1 WHEN 'tested' THEN 2
                WHEN 'locally_proved' THEN 3 WHEN 'executed' THEN 4 END
$$ LANGUAGE sql IMMUTABLE;

CREATE OR REPLACE FUNCTION capability_evidence_check() RETURNS trigger AS $$
DECLARE ok boolean;
BEGIN
  IF NEW.level = 'executed' THEN
    SELECT EXISTS (SELECT 1 FROM executions e JOIN isolated_adapters a ON a.adapter = e.adapter
                   WHERE e.id = NEW.execution_id AND e.capability_id = NEW.capability_id AND e.status = 'succeeded') INTO ok;
    IF NOT ok THEN
      RAISE EXCEPTION 'executed evidence needs a succeeded execution of this capability on an isolated runtime';
    END IF;
  ELSIF NEW.level = 'locally_proved' THEN
    SELECT EXISTS (SELECT 1 FROM executions e WHERE e.id = NEW.execution_id AND e.capability_id = NEW.capability_id
                   AND e.status = 'succeeded' AND e.adapter IN ('mock','local')) INTO ok;
    IF NOT ok THEN
      RAISE EXCEPTION 'locally_proved evidence needs a succeeded run of this capability on this machine (mock or local runtime)';
    END IF;
    IF NEW.details->>'script_path' IS NULL OR NEW.details->>'core_version' IS NULL OR NEW.details->>'proved_at' IS NULL THEN
      RAISE EXCEPTION 'locally_proved evidence must record script_path, core_version and proved_at';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
