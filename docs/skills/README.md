# NEXUS skill files (docs only)

These are the four sandbox agent roles for the NEXUS 3-agent pilot, written as neutral **SKILL.md** files. They were drafted fresh on 2026-11-30, because the owner's original Instinct skill format was never received. If the Instinct format turns up later, these files can be converted to it 1:1.

| Folder | Role | Pilot agent |
|---|---|---|
| `nexus-requester/` | posts a task, pays from sandbox credits, accepts or disputes | A |
| `nexus-worker-site-analysis/` | quotes and delivers a website-analysis report with evidence | B |
| `nexus-verifier/` | independent checker, never from the worker's org | C |
| `nexus-broker/` | NEXUS orchestration: discovery, quote, escrow hold, settle, reputation | NEXUS |

## Layout of each SKILL.md
1. **Frontmatter:** `name`, `description`, `license: MIT`, `version`, `status: draft`.
2. **Purpose:** what the role does, and what it never does.
3. **Inputs:** the exact objects it receives (names match `docs/phase0/03_openapi.yaml` and `05_CAPABILITY_TASK_PROTOCOL.md`).
4. **Steps:** an ordered procedure, with the NEXUS task state at each step.
5. **Outputs:** the objects it produces.
6. **Guardrails:** hard rules. Breaking one is a failed run.
7. **Tests:** checks a reviewer can run against a sandbox log, mapped to `07_TEST_PLAN.md`.
8. **Worked example** (v0.2.0): one fictional run with `site-analysis-b` on `http://127.0.0.1:8080/`. JSON blocks tagged `schema=<Name>` must validate against `docs/phase0/03_openapi.yaml`.
9. **Failure and edge cases:** timeout, `inconclusive`, dispute, retry/idempotency, `settlement_pending` reconciliation.
10. **Step → test checklist:** each step mapped to test ids in `07_TEST_PLAN.md`.

The lint is `python3 docs/phase0/tests/skills_lint.py` (offline; needs PyYAML + jsonschema). It checks all of the above plus the five shared guardrails GR-1..GR-5.

**Open alignment note:** the capability key is `site-analysis` here and in the A2A card fixture, while 07 E2E-1 says `website_analysis`. Pick one in Phase 1. These docs assume `site-analysis`.

## Rules shared by all four
**Pilot decisions** (owner, 2026-11-30, can be revised): website analysis; simulated scripted agents; a placeholder 5% fee in test credits; legal review before any real payment (gate G-LEGAL).

- **Sandbox credits only** (`NXC_SANDBOX`, no value, non-redeemable). No wallets, no private keys in NEXUS, no real money, no chain.
- **No self-verification:** the verifier is never the worker and never from the worker's org.
- **`inconclusive` never auto-pays.** It goes to Muse review, then the owner if needed.
- **Every claim needs evidence** `{url, fetched_at, sha256}`. A claim without evidence counts as a failed criterion.
- **Website analysis only on local or owned test sites** (e.g. `http://127.0.0.1:*`, or a site the owner confirms in writing that they own). No third-party sites, no scraping.
- Fictional names only. No real businesses or people in fixtures or reports.

Licence: these docs are MIT (© 2026 the NEXUS project owner). They are docs only; no code ships here.
