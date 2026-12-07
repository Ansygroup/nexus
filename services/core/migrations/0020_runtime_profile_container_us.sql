-- ADR-017/ADR-025: a second container profile, same isolation (network `none`), different region.
--
-- Why: with the manifest asking for `none`, `gha-standard` (egress_allowlist) is refused by the router as
-- weaker than the capability allows - correctly. That leaves one place to run, so if `container-eu` is
-- unavailable the capability has nowhere to go at all. A second profile with the same isolation is redundancy
-- without widening any ceiling: it can never offer more network than `none`.
--
-- Seeded disabled like every real profile: enabling is a boot decision (NEXUS_ENABLE_RUNTIME_PROFILES), and the
-- router only picks it when the cheaper/first profile is not available.
INSERT INTO runtime_profiles(name, adapter, region, gpu, vram_mb, memory_mb, max_timeout_seconds, network, cost_micro_per_second, enabled) VALUES
  ('container-us', 'container', 'us', false, 0, 2048, 3600, 'none', 15, false)
ON CONFLICT (name) DO NOTHING;
