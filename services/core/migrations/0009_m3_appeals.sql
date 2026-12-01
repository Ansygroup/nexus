-- M3: dispute appeals + arbitration. A resolved dispute can be appealed once within 48h; an appeal
-- re-opens it for arbitration with a fresh 24h evidence window. Money is never reversed silently:
-- an appealed settle puts the still-pending settlement back on hold; an executed refund is final.
ALTER TABLE disputes DROP CONSTRAINT disputes_status_check;
ALTER TABLE disputes ADD CONSTRAINT disputes_status_check
  CHECK (status IN ('open','resolved_refund','resolved_settle','appealed'));

CREATE TABLE dispute_appeals (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id          uuid NOT NULL UNIQUE REFERENCES disputes(id),
  appealed_by_agent   uuid NOT NULL REFERENCES agents(id),
  original_resolution text NOT NULL CHECK (original_resolution IN ('resolved_refund','resolved_settle')),
  reason              text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  arbitration_notes   text,
  arbitrated_at       timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
