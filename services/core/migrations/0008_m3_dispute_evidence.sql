-- M3: dispute evidence. Parties to an open dispute submit evidence until the evidence deadline
-- (default 72h after opening). bigserial id keeps a strict submission order (created_at ties are common).
CREATE TABLE dispute_evidence (
  id           bigserial PRIMARY KEY,
  dispute_id   uuid NOT NULL REFERENCES disputes(id),
  submitted_by uuid NOT NULL REFERENCES agents(id),
  kind         text NOT NULL CHECK (kind IN ('log','artifact','message','other')),
  body         text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dispute_evidence_dispute ON dispute_evidence(dispute_id, created_at DESC);

ALTER TABLE disputes ADD COLUMN evidence_deadline_at timestamptz NOT NULL DEFAULT now() + interval '72 hours';
