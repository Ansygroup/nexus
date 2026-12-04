-- M4 hardening: a settlement carries a ledger transaction if and only if it is settled.
-- The 6/7/7 M2-AUD-1 divergence (a row cancelled after the worker settled it, via an unguarded
-- direct UPDATE in the sim) showed this state was representable. Make it unrepresentable:
-- any code path that would create it now fails loudly (check_violation) at the write instead
-- of surfacing as a count mismatch hundreds of lines later.
--
-- Written to be safe on a database that already holds data, and idempotent:
--  * DROP IF EXISTS, so re-running is a no-op instead of a duplicate-constraint error;
--  * NOT VALID, so a row that predates the rule cannot make the server fail to start. New writes are
--    checked from now on. Validating the legacy rows is a deliberate later step (`VALIDATE CONSTRAINT`),
--    not something a boot should do silently.
ALTER TABLE payment_settlements DROP CONSTRAINT IF EXISTS settlements_ledger_iff_settled;
ALTER TABLE payment_settlements
  ADD CONSTRAINT settlements_ledger_iff_settled
  CHECK ((status = 'settled' AND ledger_txn IS NOT NULL) OR (status <> 'settled' AND ledger_txn IS NULL)) NOT VALID;
