-- A runtime profile for the first capability that touches something outside this machine (owner decision
-- 2026-12-07): the `local` adapter runs NEXUS's own `fetch_url` handler, one real HTTPS GET, and nothing else.
--
-- `network` is `egress_allowlist` because the handler enforces the allowlist itself: public https only, no
-- redirects followed, loopback and private hosts refused (the test suite turns loopback on explicitly with
-- NEXUS_LOCAL_FETCH_ALLOW_LOOPBACK=1 so every branch can be proved offline).
INSERT INTO runtime_profiles(name, adapter, region, gpu, vram_mb, memory_mb, max_timeout_seconds, network, cost_micro_per_second, enabled) VALUES
  ('local-probe', 'local', 'local', false, 0, 512, 60, 'egress_allowlist', 0, true)
ON CONFLICT (name) DO UPDATE SET enabled = true, network = 'egress_allowlist';
