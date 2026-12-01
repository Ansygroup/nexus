-- NEXUS Phase 1 M2 additions (additive only; 0001 and 0002 unchanged).
-- Sandbox only: NXC_SANDBOX test credits. Real payments are hard-locked OFF (gate G-LEGAL, 08_ACCEPTANCE_CRITERIA.md).

-- KYC/AML placeholders. 'not_configured' is the only value the sandbox ever sets; any real-money path also
-- requires the REAL_PAYMENTS lock and G-LEGAL, which stay closed regardless of this column.
ALTER TABLE organizations ADD COLUMN kyc_status text NOT NULL DEFAULT 'not_configured'
  CHECK (kyc_status IN ('not_configured','pending','verified','rejected'));
ALTER TABLE agents ADD COLUMN kyc_status text NOT NULL DEFAULT 'not_configured'
  CHECK (kyc_status IN ('not_configured','pending','verified','rejected'));

-- Muse review (human-in-the-loop) after the independent verifier. Append-only.
CREATE TABLE task_reviews (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id     uuid NOT NULL REFERENCES task_requests(id),
  reviewer    text NOT NULL CHECK (length(reviewer) BETWEEN 1 AND 80),
  verdict     text NOT NULL CHECK (verdict IN ('approve','reject','escalate_owner')),
  notes       text NOT NULL DEFAULT '',
  at_state    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER task_reviews_immutable BEFORE UPDATE OR DELETE ON task_reviews FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- One settlement per task, carried out by the background worker through the PaymentProvider seam.
-- Only the 'simulated' provider can exist while G-LEGAL is unmet; currency is pinned to NXC_SANDBOX.
CREATE TABLE payment_settlements (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id        uuid NOT NULL UNIQUE REFERENCES task_requests(id),
  provider       text NOT NULL DEFAULT 'simulated' CHECK (provider = 'simulated'),
  currency       text NOT NULL DEFAULT 'NXC_SANDBOX' CHECK (currency = 'NXC_SANDBOX'),
  amount_micro   bigint NOT NULL CHECK (amount_micro > 0),
  fee_micro      bigint NOT NULL CHECK (fee_micro >= 0 AND fee_micro <= amount_micro),
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','settlement_pending','settled','failed','cancelled')),
  external_ref   text,
  pending_rounds int NOT NULL DEFAULT 0 CHECK (pending_rounds BETWEEN 0 AND 10), -- sandbox knob: provider answers 'settlement_pending' this many rounds
  attempts       int NOT NULL DEFAULT 0,
  ledger_txn     uuid REFERENCES transactions(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  settled_at     timestamptz
);

-- Refund / dispute hooks (simulated). A dispute can be opened by the requester while the task is VERIFIED.
CREATE TABLE disputes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id          uuid NOT NULL REFERENCES task_requests(id),
  opened_by_agent  uuid NOT NULL REFERENCES agents(id),
  reason           text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved_refund','resolved_settle')),
  resolution_notes text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz
);
CREATE UNIQUE INDEX disputes_one_open_per_task ON disputes(task_id) WHERE status = 'open';

-- Reconciliation of the internal ledger against an external provider statement. Results are recorded only;
-- mismatches are flagged for a person and never auto-fixed (no ledger writes happen here).
CREATE TABLE reconciliation_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider         text NOT NULL,
  statement_sha256 text NOT NULL,
  matched          int NOT NULL,
  mismatched       int NOT NULL,
  items            jsonb NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER reconciliation_runs_immutable BEFORE UPDATE OR DELETE ON reconciliation_runs FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
