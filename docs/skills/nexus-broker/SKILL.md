---
name: nexus-broker
description: NEXUS orchestration role. Runs discovery, quote collection, escrow hold, contract, verification routing, settlement and reputation for a task, enforcing the state machine and sandbox ledger rules.
license: MIT
version: 0.1.0
status: draft
---

# nexus-broker (NEXUS orchestration)

## Purpose
The broker is NEXUS itself acting on a task. It moves a task through `CREATED → DISCOVERING → QUOTED → AUTHORIZED → ACCEPTED → RUNNING → SUBMITTED → VERIFIED → SETTLED` (05 §2). It's the only role that posts ledger transactions, and it does so only at the allowed transitions.

## Inputs
- the requester's signed `TaskRequest`
- the capability registry (verified agents only)
- policies and delegations
- signed quotes
- verification results
- for each step: the current task row + `state_version`

## Steps
1. **CREATED → DISCOVERING:** run the policy check (allowlist, caps). A denial → REJECTED, with the reason recorded.
2. **DISCOVERING → QUOTED:**
   - Rank candidates by tags/keywords, then by verified outcomes, with a reason per candidate.
   - Exclude `pending_verification` endpoints and the requester's own org.
   - Collect signed quotes.
3. **QUOTED → AUTHORIZED (escrow hold):**
   - On acceptance, in **one DB transaction**: reserve escrow (key `"{task_id}:reserve"`), create the contract with a verifier from a different org than the worker, and change the state.
   - If the spend is above the threshold, put it in the approval queue first, with no reserve until approved.
4. **ACCEPTED → RUNNING → SUBMITTED:** relay events through the outbox (with `event_id` for dedupe). An A2A `TASK_STATE_COMPLETED` from the worker only means SUBMITTED.
5. **SUBMITTED → VERIFIED:** route the deliverable to the verifier chain (C's automated checks → Muse review; owner spot-check at the end).
   - `fail` with attempts < 3 → back to RUNNING.
   - 3rd fail → FAILED → REFUNDED.
   - `inconclusive` → human review (DISPUTED path). **Never settle on it.**
6. **VERIFIED → SETTLED:** post one balanced transaction (key `"{task_id}:settle"`): escrow −3.00, worker +2.85, `nexus_fees` +0.15.
   - The **5% placeholder fee** is a test-credit hypothesis (owner decision 2026-11-30).
   - Then record one `task_success` reputation event and issue a signed receipt.
7. **Timeouts:** quotes expire at `expires_at`; AUTHORIZED→EXPIRED after 10 min unsigned; RUNNING→EXPIRED at the deadline. The sweeper is idempotent.
8. Conceptually this is x402's `escrow` flow (settle → resource → settle; 05 §6), simulated only.

## Outputs
- task state transitions (logged)
- ledger transactions (sum to zero)
- contracts
- verification routing
- receipts
- reputation events
- audit rows (hash-chained)

## Guardrails
- **Money:** `NXC_SANDBOX` only, enforced by a DB CHECK. No wallets, no custody, no private keys (the DB rejects JWKs with `d`), no chain, no real payment before gate **G-LEGAL** (08).
- **No self-verification:** the verifier must differ from the worker and the worker's org (DB + API).
- **`inconclusive` never auto-pays.** Only a VERIFIED task settles.
- **Every claim in reports and receipts** links to evidence or to a ledger/audit row.
- **Website analysis tasks:** only accepted for local or owned test sites. Others are rejected at CREATED.
- **Retries are idempotent:** the same key means no second posting. Illegal state jumps are rejected by the DB.

## Tests
These map to `docs/phase0/tests/schema_test.py`, re-run 2026-11-30 with **29/29 PASS**:
- The illegal jump CREATED→SETTLED is blocked, and so is a bad `state_version`.
- A duplicate reserve with the same key is rejected. An unbalanced settlement is rejected. A balanced settlement (2.85 + 0.15) passes, and the final balances are A 7.00 / escrow 0 / B 2.85 / fees 0.15, with the ledger summing to 0.
- Overdraw, ledger update and audit delete are blocked. The audit hash chain links.
- Planned for Phase 1: T-A2A-2 (A2A COMPLETED never settles), T-X402-SIM-1 (`settlement_pending` retry is a no-op), and E2E-1..9 (07).
