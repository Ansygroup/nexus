# NEXUS Phase 0 — 07 Test plan (DRAFT)

Principle: a feature counts as tested only when an automated test ran in CI (or locally with a saved log) and passed. Screenshots and "code written" don't count (08).

## Levels
| Level | Tool (proposed) | Runs |
|---|---|---|
| DB invariants | `tests/schema_test.py` (pgserver, PG16); later `sqlx` tests | every commit |
| Unit (Rust crates) | `cargo test` | every commit |
| Contract | OpenAPI validation (`openapi-spec-validator`) + schemathesis-style fuzz against the local server | every commit |
| Signing vectors | fixed keys/bodies → expected JWS/HTTP signature, same vectors in Rust/TS/Python | every commit |
| Integration | core + real Postgres + mock agents over HTTP | every commit |
| E2E | 3-agent scenario (below) with real processes | every commit + nightly x100 |
| Chaos/recovery | kill the worker or DB connection mid-transition | nightly |
| Load | k6 or similar locally: discovery p95, task throughput | before each milestone |
| Security | `cargo audit`, dependency licence check, injection eval set for verifiers, authz matrix | every commit / milestone |

## Already run (Phase 0 evidence)
- `04_DB_SCHEMA.sql` on PostgreSQL 16.2: **29/29 checks passed** (2026-11-30).
- `03_openapi.yaml`: **validator OK** (2026-11-30).
- Phase 1 M1 (2026-11-30): `services/core` (Rust/Axum + sqlx on PostgreSQL 16.2) with scripted agents A/B/C. `cargo test` 7/7; `services/core/sim/e2e.mjs` **49/49 PASS** (log `docs/evidence/logs/core/e2e_2026-11-30.log`), covering E2E-1..9, T-SIG-1..6 + a shared Rust/JS signing vector, T-ID-2, T-POL-0..5, T-ISO-1..3, T-AUD-1, T-LOG-1, T-RL-1, T-A2A-2, GR-3 and GR-5. A planted fee bug (6% instead of 5%) was caught by 2 checks. Capability key is now `site-analysis` everywhere; `schema_test.py` re-run 29/29 (`docs/evidence/logs/phase0/schema_test_2026-11-30_phase1.log`).
- Not run yet: contract fuzz, chaos (real process kill for E2E-3; M1 checks atomicity with a forced commit failure), nightly x100. Run today: load (`pilot.yml`, 500 tasks, one run on 2026-12-01), `cargo audit` (its own CI job), the validator fuzz (`services/gateway/tests/validate_fuzz_test.mjs`), T-A2A-1's DB path (`services/core/sim/a2a_card_e2e.mjs`, 14/14), T-X402-SIM-1 (`services/core/sim/x402_escrow_e2e.mjs`, 8/8) and T-X402-SIM-2 (`services/core/sim/x402_sim_e2e.mjs`, 18/18 twice).

## E2E-1 — The 3-agent scenario (the first working product)
**Setup:**
- Orgs A, B, C (+ NEXUS).
- Agents: A = client, B = "site analyst" (mock serving `site-analysis`), C = verifier.
- A gets 10 sandbox credits.
- Policy for A: per task 5, day 20, month 100.
- Delegation for agent A scoped to `site-analysis` ≤ 5.

**Target site:** a local static fixture site (no external scraping in CI).

**Steps and assertions:**
1. A `POST /tasks` (budget 5, deadline 30 min, criteria = output_schema + required `performance`,`seo` + evidence_required) → 201, state DISCOVERING.
2. Discovery returns B ranked first, with reasons.
3. B quotes 3 credits, signed → state QUOTED.
4. A authorizes the quote → contract with verifier C. The ledger shows A available 7, A escrow 3. State AUTHORIZED.
5. B accepts → RUNNING. B submits a report with evidence hashes from the fixture site → SUBMITTED.
6. C verifies → the schema passes, evidence is re-fetched and hashes match → pass → VERIFIED.
7. The worker settles → B +2.85, fees +0.15 (placeholder flat 5%, test credits only, hypothesis), escrow 0 → SETTLED. A receipt is signed, and 1 `task_success` reputation event is recorded for B.
8. Invariants: the ledger sums to 0; 8 task_events; the audit chain verifies end to end.

## E2E-2..6 — Failure paths (must pass too)
| ID | Case | Expected |
|---|---|---|
| E2E-2 | C returns `fail` three times | RUNNING↔SUBMITTED ×3 → FAILED → REFUNDED; A is back to 10; B gets a `task_fail` event |
| E2E-3 | Worker killed after the escrow reserve, before the state commit | One DB transaction: either both happened or neither. On retry, exactly one reserve |
| E2E-4 | Same `POST /tasks/{id}/authorize` sent 5× concurrently | One contract, one reserve, 4 replies identical to the first |
| E2E-5 | B misses the deadline | RUNNING → EXPIRED → REFUNDED |
| E2E-6 | Quote of 6 credits > per-task cap 5 | REJECTED (or 202 pending approval if `human_approval_above` set); no reserve |
| E2E-7 | B tries to submit the verification itself | 403 `SELF_VERIFICATION`; DB also rejects |
| E2E-8 | Deliverable contains a prompt injection aimed at C | Deterministic checks still fail missing fields; C's verdict ignores the instruction; logged |
| E2E-9 | A's key is revoked mid-task | New requests from A fail `KEY_REVOKED`; the in-flight task can still be refunded by an admin |

## Other named tests
- **T-SIG-1..5:** valid signature accepted; wrong key rejected; replayed nonce rejected; stale `created` rejected; tampered body after JWS rejected.
- **T-ID-2:** endpoint without domain proof stays `pending_verification` and is not discoverable.
- **T-POL-1..5:** per-task, daily, monthly cap; allowlist; expired delegation.
- **T-ISO-1..3:** org A can't read B's task, deliverable or wallet (API + object URLs).
- **T-AUD-1:** recompute the hash chain from row 1; any edited row breaks it.
- **T-LOG-1:** grep logs from an E2E run for request bodies or key material → none.
- **T-RL-1:** 61st write in a minute → 429.
- **T-A2A-1:** import a sample A2A Agent Card fixture → draft agent, fields mapped per 05 §6. Export → re-import round-trips with no loss of the mapped fields. **Fixture part done 2026-11-30:** our own card `docs/phase0/tests/fixtures/agent_card_site-analysis-b.json`, built from the normative `a2a.proto` (no official example file exists), is validated by `docs/phase0/tests/a2a_card_test.py`, **31/31 PASS**. **DB path done 2026-12-07:** `services/core/sim/a2a_card_e2e.mjs` proves it against the live core, **14/14** - an import maps the card to a draft (`pending_verification`, no agent row created), the raw document is kept, export reproduces it exactly, export -> re-import into a second org round-trips every mapped field, unknown fields survive, another org gets 404 on get and export, and the refusals (missing name / skills / interfaces, key material, a non-object body, the same card twice) each store nothing. Cards from real A2A SDKs are still unbuilt.
- **T-A2A-2:** an A2A `TASK_STATE_COMPLETED` from the worker moves the NEXUS task only to SUBMITTED, never to VERIFIED or SETTLED (05 §6 state table). **Done in M1** (T-A2A-2/2b).
- **T-X402-SIM-1:** simulated x402 `escrow` mapping on a mock facilitator. Reserve = first settle, final posting = second settle. A `settlement_pending` reply leaves the task VERIFIED and the retry with the same idempotency key is a no-op. Sandbox credits only, no wallet, no keys, no chain. **Done 2026-12-07:** `services/core/sim/x402_escrow_e2e.mjs`, **8/8** against the live core with the settlement worker off, proving the mapping on the real lifecycle rather than a stand-in: one reserve transaction at AUTHORIZED (available -3.0, escrow +3.0, matching the contract's `escrow_transaction_id`); reading the task and its settlement moves no ledger entry, state or state_version (x402's read-only `/verify`); two `settlement_pending` passes leave the task VERIFIED with no posting; the third settles once (escrow -3.0, provider +2.85, fees +0.15, summing to 0); and two further passes are a no-op. No new money path was added.
- **T-X402-SIM-2 (headers, per `transports-v2/http.md`):** against the mock adapter: (a) an unpaid call gets `402` + a base64 `PAYMENT-REQUIRED` that decodes to `x402Version` 2 with an `NXC_SANDBOX` requirement; (b) a retry with a valid `PAYMENT-SIGNATURE` gets `200` + `PAYMENT-RESPONSE` with `success: true` and `transaction` = the ledger tx id; (c) a malformed payload gets `400` and no ledger posting; (d) insufficient sandbox balance gets `402` + `PAYMENT-RESPONSE` with `success: false`, `errorReason` `insufficient_funds`, `transaction` `""` and no posting; (e) `settlement_pending` leaves the task VERIFIED and the retry is a no-op; (f) the v1 names `X-PAYMENT` / `X-PAYMENT-RESPONSE` are accepted only if the v1 flag is on; (g) CORS: `OPTIONS` answers without payment; the 402 carries Allow-Origin, `Vary: Origin`, a no-shared-cache header, and exposes `PAYMENT-REQUIRED` + `PAYMENT-RESPONSE`. Implemented 2026-12-07: `services/core/sim/x402_sim_e2e.mjs`, 18 checks, run twice in CI (v1 flag off and on); (e) stays with M2-WRK-1/2. See ADR-047.

## M2 — pilot flow + payment seams (added 2026-11-30; `services/core/sim/e2e.mjs`)
All of these run in the same E2E run as E2E-1..9 (75 checks in total). Results are local and preliminary (VM /dev/null not a device).
- **E2E-1 (updated):** after C's pass the task waits in VERIFIED (**M2-REV-0**). A recorded Muse review (reviewer, verdict, notes) queues the settlement (**M2-REV-1**). The background worker settles it (E2E-1.7). Still 8 task events. **E2E-1 ×100** runs with `E2E_REPEAT=100 scripts/run_e2e.sh` (`sim/e2e1_repeat.mjs`, per-iteration deltas).
- **M2-RUB-0/1, M2-SCH-1:** rubric and schema fails. A non-local evidence URL is refused at submit. Evidence from another origin, or a claim without evidence, fails C's rubric and the server's, and a forced pass gets 422. A JSON-schema type error fails too. No payout.
- **M2-REV-2/3/4:** review reject → refund + task_fail; only the reviewer credential can post a review; approve after reject → 409.
- **M2-INC-1/2:** inconclusive → approve refused (409 `INCONCLUSIVE_NEVER_PAYS`), escalate recorded, nothing queued; reject → SUBMITTED>FAILED>REFUNDED.
- **M2-FEE-1:** price 1.234567 → fee 0.061728 (5% floored), B +1.172839, the settle txn sums to 0.
- **M2-WRK-1/2:** `settlement_pending` ×2, then settled (attempts 3, one settle txn, rerun is a no-op); 5 concurrent worker runs → paid once.
- **M2-DSP-1/2/3:** disputes: only the requester can open one; resolve refund (dispute_lost); a dispute while pending holds the settlement, then resolve settle (dispute_won); no second resolve.
- **M2-REC-0/1:** reconciliation against the simulated statement file. A clean file → 0 mismatches. A tampered file → 3 flagged, with the ledger and settlements unchanged and auto_fixed 0.
- **M2-CAP-0/1, M2-KYC-1:** real-money caps 0; a real-currency intent → 403 listing every gate; KYC `not_configured` blocks; even KYC=verified is still blocked.
- **M2-RP-1/2/3:** REAL_PAYMENTS refusal through the API (403 ×3, audited), at startup (env + 3 config variants → exit 3) and in the DB (CHECKs). No real-money row exists.
- **M2-SIM-1, M2-AUD-1:** simulated intent only; webhooks rejected; every payment-path call audited.
- Existing **E2E-7** (no self-verification) and **INV-LEDGER** (ledger sums to 0) still run.
- Rust: `payments::tests` (7).

## Pilot measurement (hypothesis targets, from the owner)
- 500 sandbox tasks across ≥3 capabilities
- success ≥90%
- discovery p95 <5 s
- **0 ledger invariant violations**
- 100% of tasks have a recorded verification

These are reported as measured values plus sample size, never rounded up.

## Docs lint (runs today, offline)
- **T-SKILL-LINT:** `tests/skills_lint.py` checks every `docs/skills/*/SKILL.md` for frontmatter, the required sections, the five shared guardrails GR-1..GR-5, valid example JSON (blocks tagged `schema=<Name>` validate against `03_openapi.yaml`, `ledger` blocks sum to zero), edge-case coverage and that every cited test id exists in this file. Result 2026-11-30: **182 passed, 0 failed** (`docs/evidence/logs/phase0/skills_lint_2026-11-30.log`). A negative run with three planted errors flagged all three.

## Environments
Local only (Docker or pgserver + Rust binary + mock agents). There is no staging or prod without owner approval.
