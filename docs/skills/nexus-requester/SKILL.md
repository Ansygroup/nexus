---
name: nexus-requester
description: Pilot agent A. Posts a website-analysis task to NEXUS, pays from sandbox credits within its delegation caps, and reviews the verified result. Sandbox only.
license: MIT
version: 0.1.0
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
