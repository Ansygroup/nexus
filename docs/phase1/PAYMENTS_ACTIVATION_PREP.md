# NEXUS — payments activation prep (Phase 1 M2, 2026-11-30)

**Status: real payments are HARD-LOCKED OFF.** Nothing in this repository can move real money. Gate **G-LEGAL** (`../phase0/08_ACCEPTANCE_CRITERIA.md`) is unmet, and this document doesn't change it. No wallet, payment gateway, card or provider account is connected. No sign-ups, no API keys, no amount cap, no source of funds and no legal position have been set. All value is `NXC_SANDBOX` test credits.

This page describes the seams the code now has, and the exact steps needed to switch real payments on **later**, once G-LEGAL has passed. It is preparation, not a plan to activate.

## 1. Seams in the code (`services/core/`)

| Seam | Where | What it does today |
|---|---|---|
| `PaymentProvider` trait: `quote`, `authorize`, `capture`, `refund`, `payout`, `status`, `verify_webhook` | `src/payments.rs` | This is the single interface any value movement goes through. |
| `SimulatedProvider` | `src/payments.rs` | The **only** implementation wired in. It accepts `NXC_SANDBOX` only (any other currency → `RealPaymentsDisabled`). It returns deterministic `sim_*` references, so a retried capture gets the same reference. It can answer `settlement_pending` for N rounds (sandbox knob). It accepts no webhooks. |
| `RealProviderStub` | `src/payments.rs` | This is the slot for a future licensed provider. **Every method returns `RealPaymentsDisabled`.** It holds no URL, key or account. `provider_for(name)` returns it for any name other than `simulated`. |
| `REAL_PAYMENTS_COMPILED_IN = false` | `src/payments.rs` | This is the compile-time lock. Nothing reads it as true. |
| `G_LEGAL` (legal_review_ref / owner_approval_ref = `None`) | `src/payments.rs` | `G_LEGAL.passed()` is false. It can't be changed at runtime. |
| Payments config + startup refusal | `config/payments.json`, `payments::load_config`, `main.rs` | The server **refuses to start (exit 3, `REAL_PAYMENTS_LOCKED`)** if `NEXUS_REAL_PAYMENTS` is truthy, if `real_payments.enabled` is true, if any real-money cap is > 0, or if the provider is not `simulated`. |
| Real-money caps | `config/payments.json` → `real_money_caps` | The caps are per task, daily, monthly and per org per month, plus a currency field. **All are 0**, and they must stay 0 while G-LEGAL is unmet. Sandbox-credit caps remain the per-org budget policies (T-POL-*). |
| Runtime lock | `POST /v1/sandbox/payments/config` | Any request to turn real payments on, switch provider or raise a cap → **403 `REAL_PAYMENTS_LOCKED`** and an audit row (`payments.config.enable_refused`). |
| Real-money gate | `payments::real_money_blockers`, `POST /v1/payments/intents` | A non-sandbox currency → 403 that lists every blocking gate: `real_payments_locked_off`, `g_legal_unmet`, `kyc_not_verified`, `aml_not_configured`, `real_money_cap_zero` and `no_real_provider`. The refusal is audited (`payments.intent.refused`). |
| KYC placeholder | `organizations.kyc_status`, `agents.kyc_status` (migration `0003`) | The default is `not_configured`. Even a row forced to `verified` doesn't unlock anything (M2-CAP-1). |
| AML placeholder | `AmlScreen` trait, `AmlNotConfigured` | It always returns `not_configured`, which blocks every real-money path. |
| Settlement worker | `src/settlement.rs` (`run_settlements_once`, `spawn_worker`) | This is an idempotent background loop: rows locked with `SKIP LOCKED`, the ledger post keyed `task:{id}:settle`, and `settlement_pending` reconciled on a later round, never re-posted. |
| Refund and dispute hooks | `POST /v1/tasks/{id}/review` (reject), `POST /v1/tasks/{id}/disputes`, `POST /v1/disputes/{id}/resolve` | These are simulated. Every refund calls `SimulatedProvider.refund` and is audited (`payment.refund`). |
| Reconciliation | `payments::reconcile`, `GET /v1/sandbox/payments/statement`, `POST /v1/sandbox/reconcile`, table `reconciliation_runs` | This compares the provider statement file with the internal settled records. Mismatches (`amount_or_task_mismatch`, `currency_mismatch`, `missing_in_ledger`, `missing_in_statement`) are **flagged and stored, never auto-fixed**. Reconciliation never writes to the ledger. |
| Audit | `audit_logs` (hash chain) | Every payment-path call is audited: `payment.quote`, `payment.settlement_queued`, `payment.capture`, `payment.refund`, `payment.reconcile`, `payment.webhook_rejected`, and refused config or intent attempts. |
| DB guards | migration `0003` | `payment_settlements.provider CHECK = 'simulated'`, `currency CHECK = 'NXC_SANDBOX'`. The wallet and offer currency CHECKs from `0001` are unchanged. |

## 2. Exact switch-on steps (only after G-LEGAL has passed)

None of these steps may be taken without the sign-offs in §3. Each step is a reviewed code change in a PR, never a runtime toggle.

1. **Legal sign-off recorded.** A written legal opinion, or a licensed provider's written confirmation of scope, for each target country: money transmission / e-money / payment services, KYC/AML and sanctions, consumer and tax rules, and custody. Plus the owner's written approval in the PR. Put both references into `G_LEGAL.legal_review_ref` and `owner_approval_ref` in `src/payments.rs`.
2. **Provider chosen by the owner.** This means the licensed provider, the account holder entity, and who holds custody. Write a new `PaymentProvider` implementation (a new file, replacing `RealProviderStub` in `provider_for`) that has:
   - idempotency keys on every call;
   - webhook signature verification in `verify_webhook`;
   - `status` polling for `settlement_pending`;
   - no stored card data.
   Keys come from a secret store, never from git.
3. **Schema migration.** A new migration widens the `payment_settlements.provider` CHECK and the `currency` CHECKs (wallets, offers, settlements) to the approved provider and currencies only. It also adds a per-currency ledger split. Real and sandbox balances never share a wallet.
4. **KYC/AML integration.** A real `AmlScreen` implementation, plus a KYC flow that sets `kyc_status = 'verified'` from the provider's or KYC vendor's result, never by hand. Sanctions screening on payouts.
5. **Caps set by the owner.** Non-zero `real_money_caps` (per task, daily, monthly, per org), with the currency. `load_config` then has to allow non-zero caps **only** when `G_LEGAL.passed()`.
6. **Lock release.** Set `REAL_PAYMENTS_COMPILED_IN = true` and relax the `real_payments.enabled` refusal in `load_config` so that it depends on `G_LEGAL.passed()`. Today it refuses unconditionally.
7. **Tests updated, not deleted.** M2-RP-1/2/3, M2-KYC-1, M2-CAP-0/1 and the Rust `payments::tests` must keep proving refusal while any gate is unmet. Add provider-sandbox tests (the provider's own test mode), a reconciliation run against a real statement export, and refund and dispute drills.
8. **Staged rollout.** Start with a test-mode provider account, then a capped pilot with one org, with daily reconciliation reviewed by a person. Expand only with owner approval.

## 3. Gates that must be signed off

| Gate | Who signs | Evidence |
|---|---|---|
| **G-LEGAL** | Lawyer / licensed provider + owner | Written opinion or provider scope confirmation, plus the owner's approval in the PR (unchanged text in 08) |
| Provider + custody choice | Owner | Provider contract / terms, account holder entity |
| KYC/AML provider | Owner (after legal) | Vendor terms, screening policy |
| Caps + currencies | Owner | Values in `config/payments.json`, reviewed in the PR |
| Security review | Reviewer | Secret handling, webhook verification, idempotency, threat model update (06) |
| M3 (policy/approvals, reputation, full disputes) | Owner | 08 milestone gate |

## 4. Activation research

The legal, provider and cost research is being prepared **separately, in parallel**, as `PAYMENTS_ACTIVATION_RESEARCH.md` (research, not advice). That research is not part of this change. Nothing in it activates anything, and the decisions in §3 stay with the owner.

## 5. Tests that prove the lock (local, preliminary: VM /dev/null not a device)

- `cargo test` `payments::tests` (7 tests): the lock and G-LEGAL are unmet; config refuses env/enabled/cap/provider; the stub refuses everything; the simulated provider is sandbox-only and idempotent; fee arithmetic; real money is always blocked; reconciliation flags and never fixes.
- E2E (75 checks):
  - M2-RP-1 refusal through the API;
  - M2-RP-2 startup refusal through the env flag and 3 config variants (exit 3);
  - M2-RP-3 the DB refuses a non-simulated settlement or a non-sandbox wallet;
  - M2-KYC-1 / M2-CAP-0 / M2-CAP-1 the gates are listed and caps are 0;
  - M2-SIM-1 webhook rejected;
  - M2-AUD-1 every payment call audited;
  - M2-REC-0/1 reconciliation.
