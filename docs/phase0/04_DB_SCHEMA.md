# NEXUS Phase 0 — 04 DB schema notes (DRAFT)

- **File:** `04_DB_SCHEMA.sql`, PostgreSQL 16, needs no extensions (`gen_random_uuid()` and `sha256()` are built in).
- **Tested 2026-11-30** on a throwaway local **PostgreSQL 16.2** (pgserver):
  - `pglast` parses 44 statements
  - applies cleanly, giving 23 base tables + 1 view
  - **29/29 checks pass** (`tests/schema_test.py`)
- **Not tested:** any hosted Postgres (Neon/Supabase), RLS (not added yet), load.

## Tables (spec list + additions)
- **Spec v1 tables, all present:** `organizations`, `agents`, `agent_endpoints`, `agent_capabilities`, `protocol_adapters`, `agent_credentials`, `service_offers`, `task_requests`, `task_quotes`, `task_contracts`, `task_deliverables`, `verification_results`, `reputation_events`, `wallets`, `transactions`, `budget_policies`, `audit_logs`.
- **Added:**
  - `ledger_entries` (double-entry lines)
  - `delegations` (bounded spend authority)
  - `task_state_transitions` (allowed-move table)
  - `task_events` (append-only transition log)
  - `idempotency_keys` (API layer)
  - `request_nonces` (replay guard)
  - view `wallet_balances`

## Invariants enforced in the DB
| Invariant | How |
|---|---|
| Only allowed task transitions; `state_version` +1 | trigger `enforce_task_transition` + `task_state_transitions` |
| Every transition logged, log immutable | trigger inserts `task_events`; `forbid_mutation` |
| Max one contract per task, one per quote | UNIQUE |
| Provider ≠ verifier | CHECK on contract + trigger on `verification_results` |
| Ledger transaction sums to 0 | deferred constraint trigger `ledger_balanced` |
| Non-mint wallets never negative | deferred constraint trigger `ledger_nonnegative` |
| Ledger postings idempotent | `transactions.idempotency_key UNIQUE` |
| Ledger append-only | `forbid_mutation` |
| Only sandbox currency | CHECK `currency = 'NXC_SANDBOX'` |
| No private keys stored | CHECK `NOT (public_jwk ? 'd')` |
| One reputation event per kind per task | UNIQUE |
| Audit tamper-evident | hash chain `prev_hash → row_hash` under an advisory lock; append-only |
| Policy caps ordered | CHECK per_task ≤ daily ≤ monthly |

## Test scenario at DB level (what the 29 checks cover)
- **Happy path:** mint 10 credits to A, then the task goes CREATED→…→SETTLED (8 logged transitions). Along the way B's quote is taken and 3 credits are reserved into A's escrow; a contract is made with verifier C; B delivers; B's self-verification is rejected; C passes it; settlement is B 2.85 + fee 0.15 (5% placeholder). The final balances are A 7.00 / escrow 0 / B 2.85 / fees 0.15, and the ledger sums to 0.
- **Rejected as expected:**
  - a private key in a JWK
  - an illegal jump to SETTLED
  - a bad state_version
  - a provider-as-verifier contract
  - a duplicate reserve
  - an unbalanced settlement
  - an overdraw
  - a ledger UPDATE
  - a duplicate reputation event
  - an audit DELETE
- **Chain:** audit chain links verified.

The fee in the test is the **placeholder flat 5%** (owner decision 2026-11-30, can be revised): a hypothesis in sandbox test credits only, not a pricing decision.

## Migrations
- Tool: `sqlx migrate` (it matches ADR-002). File naming is `NNNN_description.sql`, applied forward only.
- This file becomes `0001_init.sql`.
- Destructive migrations (drop, rename, type-narrowing) need owner approval and a backup first.

## Next
- Row-level security per `org_id` for multi-tenant reads.
- A `pg_cron` or worker job to purge expired `idempotency_keys` and `request_nonces`.
- Partitioning `ledger_entries`/`task_events` only when volume needs it.
