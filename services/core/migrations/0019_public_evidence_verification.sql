-- 0019: public verification for `tested` evidence (decision 2026-12-07).
--
-- A level only means something if somebody else can re-run the check. `executed` needs a trusted-runner
-- signature; `tested` accepts an unsigned record, so the record itself has to carry public proof: a run page
-- and an artifact anyone can fetch without a credential, plus the hash that artifact must match.
--
-- src/public_evidence.rs does the fetching at record time and stores the outcome in these columns, so the
-- check runs once and the row carries its result. The constraint below is the second guard: a row written by
-- any other path (a hand INSERT, a future endpoint) cannot claim a public verification it never did.
-- NOT VALID on purpose: rows recorded before this migration are left as they are, and every new row is gated.
ALTER TABLE capability_evidence
  ADD COLUMN run_url                  text,
  ADD COLUMN artifact_url             text,
  ADD COLUMN verified_at              timestamptz,
  ADD COLUMN verified_artifact_sha256 text CHECK (verified_artifact_sha256 IS NULL OR verified_artifact_sha256 ~ '^[0-9a-f]{64}$');

ALTER TABLE capability_evidence
  ADD CONSTRAINT capability_evidence_public_verification CHECK (
    recorded_by <> 'sandbox-root' OR level <> 'tested' OR (
      run_url IS NOT NULL
      AND artifact_url IS NOT NULL
      AND verified_at IS NOT NULL
      AND verified_artifact_sha256 = artifact_sha256
    )
  ) NOT VALID;
