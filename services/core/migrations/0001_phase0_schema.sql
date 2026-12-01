-- NEXUS Phase 0 DB schema (PostgreSQL 16). DRAFT, PROPOSED. Sandbox credits only: no real money tables.
-- Conventions: uuid PKs, timestamptz, money as BIGINT minor units of a sandbox credit (1 credit = 1,000,000 micro-credits).
-- Ledger: double-entry; balances derived from entries; entries immutable.

-- No extensions required: gen_random_uuid() and sha256() are built into PostgreSQL 13+/11+.

-- ---------- Identity ----------
CREATE TABLE organizations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  kind          text NOT NULL DEFAULT 'developer' CHECK (kind IN ('developer','company','nexus_system')),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleted')),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organizations(id),
  handle          text NOT NULL UNIQUE CHECK (handle ~ '^[a-z0-9][a-z0-9._-]{2,62}$'),
  name            text NOT NULL,
  version         text NOT NULL,
  description     text,
  status          text NOT NULL DEFAULT 'pending_verification'
                  CHECK (status IN ('pending_verification','active','suspended','revoked')),
  agent_card      jsonb,             -- last imported/exported A2A Agent Card (mapping in 05)
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Public keys only. NEXUS never stores agent private keys.
CREATE TABLE agent_credentials (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id      uuid NOT NULL REFERENCES agents(id),
  kid           text NOT NULL,
  alg           text NOT NULL CHECK (alg IN ('EdDSA','ES256')),
  public_jwk    jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','rotated','revoked')),
  not_before    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz,
  revoked_at    timestamptz,
  revoke_reason text,
  UNIQUE (agent_id, kid),
  CHECK (public_jwk ? 'kty' AND NOT (public_jwk ? 'd'))   -- reject private key material
);

CREATE TABLE protocol_adapters (
  id         text PRIMARY KEY,   -- 'a2a','mcp','http','acp','x402'
  name       text NOT NULL,
  spec_url   text,
  phase      text NOT NULL DEFAULT 'planned' CHECK (phase IN ('planned','experimental','supported','deprecated'))
);

CREATE TABLE agent_endpoints (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id    uuid NOT NULL REFERENCES agents(id),
  protocol_id text NOT NULL REFERENCES protocol_adapters(id),
  url         text NOT NULL CHECK (url ~ '^https://'),
  verified_at timestamptz,         -- domain-control proof (well-known file / signed card)
  status      text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified','verified','failing','disabled')),
  UNIQUE (agent_id, protocol_id, url)
);

-- ---------- Registry / discovery ----------
CREATE TABLE agent_capabilities (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id       uuid NOT NULL REFERENCES agents(id),
  capability_key text NOT NULL CHECK (capability_key ~ '^[a-z0-9_.-]{2,80}$'),
  description    text NOT NULL,
  tags           text[] NOT NULL DEFAULT '{}',
  input_schema   jsonb NOT NULL DEFAULT '{}',
  output_schema  jsonb NOT NULL DEFAULT '{}',
  verifier_kind  text NOT NULL DEFAULT 'agent' CHECK (verifier_kind IN ('deterministic','agent','human')),
  content_hash   text NOT NULL,     -- sha256 of canonical (JCS) schema pair, for dedup
  -- embedding vector(…) added only when pgvector is justified (ADR-007)
  UNIQUE (agent_id, capability_key)
);
CREATE INDEX agent_capabilities_hash_idx ON agent_capabilities(content_hash);
CREATE INDEX agent_capabilities_tags_idx ON agent_capabilities USING gin(tags);

CREATE TABLE service_offers (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  capability_id  uuid NOT NULL REFERENCES agent_capabilities(id),
  pricing_model  text NOT NULL CHECK (pricing_model IN ('per_task','per_unit','quote_required')),
  currency       text NOT NULL DEFAULT 'NXC_SANDBOX' CHECK (currency = 'NXC_SANDBOX'),  -- sandbox only in v1
  amount_micro   bigint CHECK (amount_micro IS NULL OR amount_micro >= 0),
  max_concurrent int NOT NULL DEFAULT 1 CHECK (max_concurrent BETWEEN 1 AND 1000),
  timeout_s      int NOT NULL DEFAULT 1800 CHECK (timeout_s BETWEEN 1 AND 604800),
  active         boolean NOT NULL DEFAULT true,
  CHECK (pricing_model = 'quote_required' OR amount_micro IS NOT NULL)
);

-- ---------- Policy ----------
CREATE TABLE budget_policies (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES organizations(id),
  agent_id           uuid REFERENCES agents(id),   -- null = org-wide
  per_task_max_micro bigint NOT NULL CHECK (per_task_max_micro >= 0),
  daily_max_micro    bigint NOT NULL CHECK (daily_max_micro >= 0),
  monthly_max_micro  bigint NOT NULL CHECK (monthly_max_micro >= 0),
  human_approval_above_micro bigint,              -- null = never auto-approve above per_task_max
  allowed_counterparty_orgs uuid[],               -- null = any verified org
  allowed_capabilities text[],
  active             boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (per_task_max_micro <= daily_max_micro AND daily_max_micro <= monthly_max_micro)
);

-- Delegation: spend authority bound to a prior signed grant (AP2-style mandate, NEXUS-internal in v1).
CREATE TABLE delegations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organizations(id),
  grantee_agent   uuid NOT NULL REFERENCES agents(id),
  policy_id       uuid NOT NULL REFERENCES budget_policies(id),
  scope           jsonb NOT NULL,        -- capabilities, max amount, counterparties
  granted_by      text NOT NULL,         -- human user id or parent delegation id
  signature_jws   text NOT NULL,
  not_after       timestamptz NOT NULL,
  revoked_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- ---------- Tasks ----------
CREATE TABLE task_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_agent  uuid NOT NULL REFERENCES agents(id),
  delegation_id    uuid REFERENCES delegations(id),
  capability_key   text NOT NULL,
  input            jsonb NOT NULL,
  acceptance_criteria jsonb NOT NULL,   -- machine-checkable where possible (05 §4)
  budget_max_micro bigint NOT NULL CHECK (budget_max_micro > 0),
  deadline         timestamptz NOT NULL,
  state            text NOT NULL DEFAULT 'CREATED' CHECK (state IN
                   ('CREATED','DISCOVERING','QUOTED','AUTHORIZED','ACCEPTED','RUNNING','SUBMITTED','VERIFIED','SETTLED',
                    'REJECTED','EXPIRED','CANCELLED','DISPUTED','FAILED','REFUNDED')),
  state_version    int NOT NULL DEFAULT 0,          -- optimistic concurrency
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX task_requests_state_idx ON task_requests(state, deadline);

-- Append-only transition log; the allowed-transition table is enforced by trigger below.
CREATE TABLE task_state_transitions (
  allowed_from text NOT NULL,
  allowed_to   text NOT NULL,
  PRIMARY KEY (allowed_from, allowed_to)
);
INSERT INTO task_state_transitions VALUES
 ('CREATED','DISCOVERING'),('CREATED','CANCELLED'),('CREATED','REJECTED'),
 ('DISCOVERING','QUOTED'),('DISCOVERING','EXPIRED'),('DISCOVERING','CANCELLED'),('DISCOVERING','FAILED'),
 ('QUOTED','AUTHORIZED'),('QUOTED','REJECTED'),('QUOTED','EXPIRED'),('QUOTED','CANCELLED'),
 ('AUTHORIZED','ACCEPTED'),('AUTHORIZED','EXPIRED'),('AUTHORIZED','CANCELLED'),
 ('ACCEPTED','RUNNING'),('ACCEPTED','CANCELLED'),('ACCEPTED','FAILED'),
 ('RUNNING','SUBMITTED'),('RUNNING','FAILED'),('RUNNING','EXPIRED'),('RUNNING','CANCELLED'),
 ('SUBMITTED','VERIFIED'),('SUBMITTED','FAILED'),('SUBMITTED','DISPUTED'),('SUBMITTED','RUNNING'),
 ('VERIFIED','SETTLED'),('VERIFIED','DISPUTED'),
 ('DISPUTED','SETTLED'),('DISPUTED','REFUNDED'),
 ('FAILED','REFUNDED'),('EXPIRED','REFUNDED'),('CANCELLED','REFUNDED');

CREATE TABLE task_events (
  id          bigserial PRIMARY KEY,
  task_id     uuid NOT NULL REFERENCES task_requests(id),
  from_state  text NOT NULL,
  to_state    text NOT NULL,
  actor       text NOT NULL,
  reason      text,
  at          timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION enforce_task_transition() RETURNS trigger AS $$
BEGIN
  IF NEW.state <> OLD.state THEN
    IF NOT EXISTS (SELECT 1 FROM task_state_transitions WHERE allowed_from = OLD.state AND allowed_to = NEW.state) THEN
      RAISE EXCEPTION 'illegal task transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.state_version <> OLD.state_version + 1 THEN
      RAISE EXCEPTION 'state_version must increment by 1' USING ERRCODE = 'serialization_failure';
    END IF;
    INSERT INTO task_events(task_id, from_state, to_state, actor)
      VALUES (NEW.id, OLD.state, NEW.state, coalesce(current_setting('nexus.actor', true), 'system'));
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER task_requests_transition BEFORE UPDATE ON task_requests
  FOR EACH ROW EXECUTE FUNCTION enforce_task_transition();

CREATE TABLE task_quotes (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id        uuid NOT NULL REFERENCES task_requests(id),
  provider_agent uuid NOT NULL REFERENCES agents(id),
  offer_id       uuid REFERENCES service_offers(id),
  amount_micro   bigint NOT NULL CHECK (amount_micro > 0),
  sla_seconds    int NOT NULL CHECK (sla_seconds > 0),
  plan           text,
  signature_jws  text NOT NULL,
  expires_at     timestamptz NOT NULL,
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open','selected','declined','expired')),
  UNIQUE (task_id, provider_agent)
);

CREATE TABLE task_contracts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id          uuid NOT NULL UNIQUE REFERENCES task_requests(id),   -- at most one contract per task
  quote_id         uuid NOT NULL UNIQUE REFERENCES task_quotes(id),
  provider_agent   uuid NOT NULL REFERENCES agents(id),
  verifier_agent   uuid REFERENCES agents(id),   -- null when deterministic verifier
  amount_micro     bigint NOT NULL CHECK (amount_micro > 0),
  terms_hash       text NOT NULL,                 -- sha256(JCS(terms)), signed by both sides
  requester_sig    text NOT NULL,
  provider_sig     text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (verifier_agent IS NULL OR verifier_agent <> provider_agent)   -- no self-verification
);

CREATE TABLE task_deliverables (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id   uuid NOT NULL REFERENCES task_contracts(id),
  attempt       int NOT NULL CHECK (attempt BETWEEN 1 AND 3),
  object_key    text,             -- S3-compatible key for large artifacts
  inline_result jsonb,
  evidence      jsonb NOT NULL DEFAULT '[]',   -- URLs fetched, timestamps, hashes
  content_hash  text NOT NULL,
  provider_sig  text NOT NULL,
  submitted_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (contract_id, attempt),
  CHECK (object_key IS NOT NULL OR inline_result IS NOT NULL)
);

CREATE TABLE verification_results (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deliverable_id  uuid NOT NULL REFERENCES task_deliverables(id),
  verifier_kind   text NOT NULL CHECK (verifier_kind IN ('deterministic','agent','human')),
  verifier_agent  uuid REFERENCES agents(id),
  verdict         text NOT NULL CHECK (verdict IN ('pass','fail','inconclusive')),
  checks          jsonb NOT NULL,      -- per-criterion results
  score           numeric(5,4) CHECK (score BETWEEN 0 AND 1),
  verifier_sig    text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (verifier_kind <> 'agent' OR verifier_agent IS NOT NULL)
);

-- Self-verification guard (provider can never verify own deliverable).
CREATE OR REPLACE FUNCTION forbid_self_verification() RETURNS trigger AS $$
DECLARE prov uuid;
BEGIN
  SELECT c.provider_agent INTO prov FROM task_deliverables d JOIN task_contracts c ON c.id = d.contract_id
   WHERE d.id = NEW.deliverable_id;
  IF NEW.verifier_agent IS NOT NULL AND NEW.verifier_agent = prov THEN
    RAISE EXCEPTION 'provider cannot verify its own deliverable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER verification_no_self BEFORE INSERT ON verification_results
  FOR EACH ROW EXECUTE FUNCTION forbid_self_verification();

-- ---------- Reputation ----------
CREATE TABLE reputation_events (
  id           bigserial PRIMARY KEY,
  agent_id     uuid NOT NULL REFERENCES agents(id),
  task_id      uuid REFERENCES task_requests(id),
  kind         text NOT NULL CHECK (kind IN ('task_success','task_fail','late','cancelled_by_provider',
                                             'price_kept','price_changed','dispute_lost','dispute_won','security_violation')),
  weight       numeric(6,3) NOT NULL DEFAULT 1,
  evidence_ref text NOT NULL,          -- verification_results.id or audit id
  at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, task_id, kind)     -- one event per kind per task (idempotent)
);

-- ---------- Sandbox ledger (double-entry) ----------
CREATE TABLE wallets (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id    uuid REFERENCES organizations(id),
  kind      text NOT NULL CHECK (kind IN ('org_available','org_escrow','nexus_fees','nexus_mint')),
  currency  text NOT NULL DEFAULT 'NXC_SANDBOX' CHECK (currency = 'NXC_SANDBOX'),
  UNIQUE (org_id, kind)
);

CREATE TABLE transactions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             text NOT NULL CHECK (kind IN ('mint','reserve','release','settle','fee','refund')),
  task_id          uuid REFERENCES task_requests(id),
  idempotency_key  text NOT NULL UNIQUE,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ledger_entries (
  id             bigserial PRIMARY KEY,
  transaction_id uuid NOT NULL REFERENCES transactions(id),
  wallet_id      uuid NOT NULL REFERENCES wallets(id),
  amount_micro   bigint NOT NULL CHECK (amount_micro <> 0),   -- +credit / -debit
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_entries_wallet_idx ON ledger_entries(wallet_id);

-- Every transaction must balance to zero; checked at commit.
CREATE OR REPLACE FUNCTION check_txn_balanced() RETURNS trigger AS $$
DECLARE s bigint;
BEGIN
  SELECT coalesce(sum(amount_micro),0) INTO s FROM ledger_entries WHERE transaction_id = NEW.transaction_id;
  IF s <> 0 THEN
    RAISE EXCEPTION 'transaction % unbalanced by %', NEW.transaction_id, s USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER ledger_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_txn_balanced();

-- Non-mint wallets may not go negative (checked at commit).
CREATE OR REPLACE FUNCTION check_wallet_nonnegative() RETURNS trigger AS $$
DECLARE b bigint; k text;
BEGIN
  SELECT kind INTO k FROM wallets WHERE id = NEW.wallet_id;
  IF k = 'nexus_mint' THEN RETURN NULL; END IF;
  SELECT coalesce(sum(amount_micro),0) INTO b FROM ledger_entries WHERE wallet_id = NEW.wallet_id;
  IF b < 0 THEN
    RAISE EXCEPTION 'wallet % would go negative (%)', NEW.wallet_id, b USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER ledger_nonnegative AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_wallet_nonnegative();

CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER ledger_immutable BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER task_events_immutable BEFORE UPDATE OR DELETE ON task_events FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE VIEW wallet_balances AS
  SELECT w.id AS wallet_id, w.org_id, w.kind, coalesce(sum(e.amount_micro),0) AS balance_micro
  FROM wallets w LEFT JOIN ledger_entries e ON e.wallet_id = w.id GROUP BY w.id;

-- ---------- Idempotency (API layer) ----------
CREATE TABLE idempotency_keys (
  key           text NOT NULL,
  org_id        uuid NOT NULL REFERENCES organizations(id),
  method        text NOT NULL,
  path          text NOT NULL,
  request_hash  text NOT NULL,
  response_code int,
  response_body jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  PRIMARY KEY (org_id, key)
);

-- ---------- Signed-request replay guard ----------
CREATE TABLE request_nonces (
  agent_id  uuid NOT NULL REFERENCES agents(id),
  nonce     text NOT NULL,
  seen_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, nonce)
);

-- ---------- Audit (tamper-evident hash chain) ----------
CREATE TABLE audit_logs (
  id          bigserial PRIMARY KEY,
  org_id      uuid,
  actor_type  text NOT NULL CHECK (actor_type IN ('agent','human','system')),
  actor_id    text,
  action      text NOT NULL,
  target      text,
  details     jsonb NOT NULL DEFAULT '{}',
  prev_hash   text,
  row_hash    text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION audit_chain() RETURNS trigger AS $$
DECLARE p text;
BEGIN
  PERFORM pg_advisory_xact_lock(4242);
  SELECT row_hash INTO p FROM audit_logs ORDER BY id DESC LIMIT 1;
  NEW.prev_hash := p;
  NEW.row_hash := encode(sha256(convert_to(coalesce(p,'') || NEW.actor_type || coalesce(NEW.actor_id,'') || NEW.action ||
                  coalesce(NEW.target,'') || NEW.details::text || NEW.at::text, 'UTF8')), 'hex');
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_logs_chain BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_chain();
CREATE TRIGGER audit_logs_immutable BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

INSERT INTO protocol_adapters(id,name,spec_url,phase) VALUES
 ('http','HTTP + OpenAPI',NULL,'planned'),
 ('a2a','Agent2Agent (A2A)','https://a2a-protocol.org/','planned'),
 ('mcp','Model Context Protocol',NULL,'planned'),
 ('acp','Virtuals ACP','https://os.virtuals.io/acp/overview','planned'),
 ('x402','x402',NULL,'planned');
-- spec_url left NULL where an official URL was not confirmed in Phase 0 research.
