-- ADR-010 / ADR-047: the x402 sandbox adapter posts its own transaction kind.
--
-- A paid mock-resource call moves the price from the org's available wallet to the mint wallet, exactly like any
-- other settlement posting, but it is not a task settlement. Keeping it as 'settle' would quietly break the
-- payment-path invariant M2-AUD-1 asserts (settled payment_settlements = transactions of kind 'settle'), and
-- pilot_500's double-settle query groups by task_id, where every x402 row (task_id NULL) would land in one group.
-- Idempotent: the constraint is dropped by name only when it exists, so a database that already ran this file
-- (or was created from a newer schema) starts normally.
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_kind_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_kind_check
  CHECK (kind IN ('mint','reserve','release','settle','fee','refund','x402_settle'));
