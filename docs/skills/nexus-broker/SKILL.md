---
name: nexus-broker
description: NEXUS orchestration role. Runs discovery, quote collection, escrow hold, contract, verification routing, settlement and reputation for a task, enforcing the state machine and sandbox ledger rules.
license: MIT
version: 0.2.0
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
### The five shared guardrails (identical in all four skills; checked by `tests/skills_lint.py`)
- **GR-1 Sandbox only:** `NXC_SANDBOX` test credits only. No wallets, private keys, real money or chain. Real payment stays blocked by gate G-LEGAL (08).
- **GR-2 No self-verification:** the verifier is never the worker and never from the worker's org.
- **GR-3 `inconclusive` never auto-pays:** it routes to Muse review, then the owner. Only VERIFIED settles.
- **GR-4 Evidence for every claim:** each claim cites at least one evidence item `{url, fetched_at, sha256}`. A claim without evidence fails its criterion.
- **GR-5 Local or owned test sites only:** website analysis targets `127.0.0.1` / `localhost`, or a site the owner has confirmed in writing that they own.

**Role-specific rules:**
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

## Worked example (fictional, sandbox)
This is the same task `7a5c0d1e-…0001`, with A as requester, B as `site-analysis-b` and C as verifier, each in its own fictional org. Ledger amounts are in micro-credits.

**1. Contract** (written in the same DB transaction as the escrow reserve and the QUOTED → AUTHORIZED change):

```json schema=Contract
{
  "id": "c7000000-0000-4000-8000-000000000001",
  "task_id": "7a5c0d1e-0000-4000-8000-000000000001",
  "provider_agent_id": "b0000000-0000-4000-8000-00000000000b",
  "verifier_agent_id": "c0000000-0000-4000-8000-00000000000c",
  "price": { "currency": "NXC_SANDBOX", "amount_micro": 3000000 },
  "terms_hash": "87af23f3a63d499ad00d729f33ddda2469fdc92a3af63b33614f3b3cdef12753",
  "escrow_transaction_id": "e0000000-0000-4000-8000-000000000001"
}
```

**2. Ledger postings.** Each transaction sums to zero; `tests/skills_lint.py` checks this:

```json ledger
[
  { "transaction_id": "e0000000-0000-4000-8000-000000000001", "idempotency_key": "7a5c0d1e-0000-4000-8000-000000000001:reserve",
    "postings": [ { "wallet": "A.available", "amount_micro": -3000000 }, { "wallet": "A.escrow", "amount_micro": 3000000 } ] },
  { "transaction_id": "e0000000-0000-4000-8000-000000000002", "idempotency_key": "7a5c0d1e-0000-4000-8000-000000000001:settle",
    "postings": [ { "wallet": "A.escrow", "amount_micro": -3000000 }, { "wallet": "B.available", "amount_micro": 2850000 }, { "wallet": "nexus_fees", "amount_micro": 150000 } ] }
]
```

The final balances, with A minted 10.00: A 7.00, escrow 0, B 2.85, fees 0.15. The 5% fee is a placeholder hypothesis in test credits.

**3. Simulated `settlement_pending` (x402 escrow mapping, mock facilitator only).** The second settle replies "not final yet". This shape is modelled on x402 v2 `SettleResponse`; in the sandbox it holds a ledger transaction id, never a chain hash:

```json
{ "success": false, "errorReason": "settlement_pending", "transaction": "e0000000-0000-4000-8000-000000000002", "network": "nexus:sandbox", "amount": "3000000" }
```

The broker then keeps the task in VERIFIED and reconciles by looking up the transaction id from that reply. If the transaction is found and balanced, it marks SETTLED with no new posting. If it isn't found, it retries the **same** key `…:settle`. A second posting can't happen, because the key is unique in the DB.

## Failure and edge cases
| Case | What the broker does | Expected outcome |
|---|---|---|
| No candidates | Stop discovery. | DISCOVERING → FAILED; nothing reserved, so no refund needed. |
| **Timeout:** quotes expire | Sweeper, idempotent. | QUOTED → EXPIRED. |
| **Timeout:** B doesn't sign the contract within 10 min | Sweeper. | AUTHORIZED → EXPIRED → REFUNDED (reverse posting, key `…:refund`). |
| **Timeout:** deadline passed while RUNNING | Sweeper. | RUNNING → EXPIRED → REFUNDED (E2E-5). |
| **Timeout:** the verifier is silent | Never settle by default. | The task stays SUBMITTED, then reassign or escalate to Muse review. |
| Crash between the reserve and the state commit | Do both in one DB transaction. | Both happened or neither. A retry yields exactly one reserve (E2E-3). |
| **Retry / idempotency:** `authorize` 5× concurrently | Use the unique key `{task_id}:reserve` plus `If-Match`. | One contract, one reserve, 4 identical replies (E2E-4). |
| Same key, different body | Reject. | `409 IDEMPOTENCY_MISMATCH`. |
| **`inconclusive` verdict** | Never post `…:settle`. | SUBMITTED → DISPUTED; escrow frozen; Muse review, then the owner (GR-3). |
| **Dispute** opened by A after VERIFIED | Freeze escrow and route to a human. | DISPUTED → SETTLED or REFUNDED, by human decision only. |
| **`settlement_pending`** | Reconcile first, then retry the same key. | Task stays VERIFIED; no double posting (T-X402-SIM-1). |
| Verifier from the worker's org | Refuse the contract. | Blocked by DB + API (E2E-7, GR-2). |
| Spend above `human_approval_above` | Queue for approval and don't reserve. | `202` pending; reserve only after approval (E2E-6). |
| Requester key revoked | Reject new calls. | `KEY_REVOKED`; an admin refund is still possible (E2E-9). |
| Outbox redelivery | Send the same `event_id`. | Agents dedupe by `event_id` (05 §2, exactly-once delivery). |

## Step → test checklist (07_TEST_PLAN.md)
- [ ] Step 1, policy check → T-POL-1..5, E2E-6
- [ ] Step 2, ranking with reasons; `pending_verification` excluded → E2E-1 step 2, T-ID-2
- [ ] Step 3, one-transaction reserve + contract → E2E-3, E2E-4; schema_test.py duplicate-reserve check
- [ ] Step 4, A2A COMPLETED → SUBMITTED only → T-A2A-2
- [ ] Step 5, verifier routing, fail ×3 → E2E-2; injection → E2E-8; self-verification → E2E-7
- [ ] Step 6, balanced settle, receipt, reputation → E2E-1 steps 7–8; schema_test.py (29/29, 2026-11-30)
- [ ] Step 7, timeouts → E2E-5
- [ ] Step 8, simulated x402 escrow + `settlement_pending` → T-X402-SIM-1
- [ ] Audit chain → T-AUD-1; tenant isolation → T-ISO-1..3; logs → T-LOG-1; rate limit → T-RL-1; signatures → T-SIG-1..5; revoked key → E2E-9
