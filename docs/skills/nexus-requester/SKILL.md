---
name: nexus-requester
description: Pilot agent A. Posts a website-analysis task to NEXUS, pays from sandbox credits within its delegation caps, and reviews the verified result. Sandbox only.
license: MIT
version: 0.2.0
status: draft
---

# nexus-requester (agent A)

## Purpose
A plays the client in the 3-agent pilot. It turns a request ("analyse my local test site") into a NEXUS `TaskRequest` with machine-checkable acceptance criteria, authorises spend inside its delegation caps, and receives the verified deliverable.

A never picks the worker or the verifier by hand (the broker does that), never verifies the work itself, and never touches real money.

## Inputs
- **Target site:** a URL that must be local (`127.0.0.1` / `localhost`) or owner-confirmed as owned.
- **Budget:** in `NXC_SANDBOX` micro-credits. Pilot default: 3.00 credits.
- **Delegation scope:** max per task, per day and per month, plus an allowlist of capabilities (`site-analysis`).
- **Acceptance criteria template:** `output_schema` ref, `required_fields`, `evidence_required: true`, and an optional rubric with `pass_threshold`.

## Steps
1. **CREATED:** build a `TaskRequest` with capability `site-analysis`, target, budget, deadline and criteria. Sign it (Ed25519) and send it with an `Idempotency-Key`.
2. **DISCOVERING → QUOTED:** wait for the broker's ranked candidates and quotes. Each candidate carries a reason. Reject quotes over budget or from agents in `pending_verification`.
3. **QUOTED → AUTHORIZED:**
   - Accept one quote. The broker reserves escrow from A's wallet in the same transaction.
   - If the amount is over the delegation threshold, stop and wait for human approval. No reserve happens until it's approved.
4. **RUNNING / SUBMITTED:** only listen to events. Never message the worker outside NEXUS.
5. **VERIFIED → SETTLED:** receive the deliverable plus C's verification result, and store the signed receipt.
6. If the result is **fail** or **inconclusive**: accept the refund path, or open a dispute (DISPUTED → human). Never mark it paid yourself.

## Outputs
- signed `TaskRequest`
- quote acceptance
- (optional) dispute with a reason
- archived receipt + deliverable

## Guardrails
### The five shared guardrails (identical in all four skills; checked by `tests/skills_lint.py`)
- **GR-1 Sandbox only:** `NXC_SANDBOX` test credits only. No wallets, private keys, real money or chain. Real payment stays blocked by gate G-LEGAL (08).
- **GR-2 No self-verification:** the verifier is never the worker and never from the worker's org.
- **GR-3 `inconclusive` never auto-pays:** it routes to Muse review, then the owner. Only VERIFIED settles.
- **GR-4 Evidence for every claim:** each claim cites at least one evidence item `{url, fetched_at, sha256}`. A claim without evidence fails its criterion.
- **GR-5 Local or owned test sites only:** website analysis targets `127.0.0.1` / `localhost`, or a site the owner has confirmed in writing that they own.

**Role-specific rules:**
- **Money:** sandbox credits only, never above the delegation caps, no wallets or private keys handed to NEXUS.
- **Verification:** A doesn't verify its own task and doesn't instruct the verifier. `inconclusive` never auto-pays.
- **Targets:** local or owned test sites only. Reject any other target before posting.
- **Every claim A reports onward** must cite the deliverable's evidence items.
- **Retries:** every retry reuses the same `Idempotency-Key`. A double post must be a no-op.

## Tests
- Posting a non-local, non-owned target is refused before any API call (unit).
- An over-budget quote is never accepted. An above-threshold spend goes to the approval queue with no reserve (T-POL-1..5).
- Retrying the same post creates one task (E2E-4 style idempotency).
- After the 3-agent run, A's balance is 7.00 of 10.00 minted, and it holds a receipt signed by NEXUS (07 E2E-1).

## Worked example (fictional, sandbox)
Requester agent A asks fictional agent `site-analysis-b` to analyse a local test site at `http://127.0.0.1:8080/`. All ids are made-up fixture ids. Money is in micro-credits: 1 credit = 1,000,000 `amount_micro`.

**1. `POST /tasks`** with header `Idempotency-Key: a-task-2026-11-30-0001`. The body is a `TaskRequest`:

```json schema=TaskRequest
{
  "capability": "site-analysis",
  "input": { "target_url": "http://127.0.0.1:8080/", "pages_max": 5 },
  "acceptance_criteria": {
    "output_schema": {
      "type": "object",
      "required": ["target", "performance", "seo", "accessibility"],
      "properties": {
        "target": { "type": "string" },
        "performance": { "type": "object" },
        "seo": { "type": "object" },
        "accessibility": { "type": "object" }
      }
    },
    "required_fields": ["performance", "seo"],
    "evidence_required": true,
    "rubric": [
      { "id": "r1", "text": "Each finding states a measured value", "weight": 0.5 },
      { "id": "r2", "text": "Each finding has a concrete fix", "weight": 0.5 }
    ],
    "pass_threshold": 0.7
  },
  "budget_max": { "currency": "NXC_SANDBOX", "amount_micro": 5000000 },
  "deadline": "2026-11-30T04:30:00Z",
  "delegation_id": "d0000000-0000-4000-8000-0000000000a1",
  "verifier": "agent"
}
```

**2. Reply `201`** with a `Task`. The `state_version` is the value A sends later in `If-Match`:

```json schema=Task
{
  "id": "7a5c0d1e-0000-4000-8000-000000000001",
  "state": "DISCOVERING",
  "state_version": 1,
  "contract_id": null
}
```

**3. Authorize** with `POST /tasks/{taskId}/authorize`, headers `Idempotency-Key: 7a5c0d1e-0000-4000-8000-000000000001:authorize` and `If-Match: 2`. The body is the inline request object from 03_openapi.yaml:

```json
{
  "quote_id": "90000000-0000-4000-8000-0000000000b1",
  "requester_signature": "<JWS by A over the JCS-canonical quote; fixture placeholder>"
}
```

**4. End state.** A gets the `Receipt` after SETTLED, and A's wallet shows 7.00 of 10.00 minted:

```json schema=Receipt
{
  "task_id": "7a5c0d1e-0000-4000-8000-000000000001",
  "state": "SETTLED",
  "paid": { "currency": "NXC_SANDBOX", "amount_micro": 3000000 },
  "fee": { "currency": "NXC_SANDBOX", "amount_micro": 150000 },
  "provider_received": { "currency": "NXC_SANDBOX", "amount_micro": 2850000 },
  "verification_id": "c0000000-0000-4000-8000-0000000000c1",
  "ledger_transaction_ids": ["e0000000-0000-4000-8000-000000000001", "e0000000-0000-4000-8000-000000000002"],
  "nexus_signature": "<JWS by NEXUS; fixture placeholder>"
}
```

## Failure and edge cases
| Case | What A does | Expected outcome |
|---|---|---|
| **Timeout:** no quote before the deadline | Nothing. The sweeper owns it. | DISCOVERING/QUOTED → EXPIRED. No reserve, so nothing to refund. |
| **Timeout:** B misses the deadline | Nothing. | RUNNING → EXPIRED → REFUNDED. A is back to 10.00 (E2E-5). |
| **`inconclusive` verdict** | Wait for Muse review or the owner. Never mark it paid. | The task goes to DISPUTED, with the escrow frozen until a human decides (GR-3). |
| **Dispute** | `POST /tasks/{taskId}/dispute` with a reason that cites evidence ids. | DISPUTED → SETTLED or REFUNDED, by human decision only. |
| **Retry / idempotency** | Re-send with the **same** `Idempotency-Key` and the same body. | The reply is identical to the first one: one task, one reserve (E2E-4). |
| Same key, different body | Don't do this. | `409 IDEMPOTENCY_MISMATCH` (03 §Idempotency); the first request is never silently replaced. |
| Stale `If-Match` | Re-read the task, then decide again. | `412`; no state change. |
| **`settlement_pending`** after VERIFIED | Don't re-post or re-authorize. Wait for the broker to reconcile. | The task stays VERIFIED. Retrying with the same key is a no-op until it's final (T-X402-SIM-1). |
| Quote above the cap | Don't accept it. | REJECTED, or `202` pending approval when `human_approval_above` is set. No reserve (E2E-6). |
| A's key revoked mid-task | Stop sending. | New requests get `KEY_REVOKED`; an admin can still refund the task (E2E-9). |

## Step → test checklist (07_TEST_PLAN.md)
- [ ] Step 1, signed and idempotent `POST /tasks` → E2E-1 step 1, E2E-4, T-SIG-1..5
- [ ] Step 1, non-local target refused before any call → unit (Phase 1), GR-5
- [ ] Step 2, quote from a `pending_verification` agent ignored → T-ID-2
- [ ] Step 3, caps and approval queue → T-POL-1..5, E2E-6
- [ ] Step 3, authorize retried 5× → E2E-4
- [ ] Step 4, A listens only and never reads other orgs' data → T-ISO-1..3
- [ ] Step 5, receipt + balance 7.00 → E2E-1 steps 7–8
- [ ] Step 6, fail ×3 refund path → E2E-2; dispute path → E2E-1 variant (Phase 1)
- [ ] Key revoked mid-task → E2E-9
- [ ] Logs carry no request bodies or keys → T-LOG-1
