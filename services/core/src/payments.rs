//! Payment seams (Phase 1 M2). Everything that would move value goes through `PaymentProvider`.
//!
//! - `SimulatedProvider` is the ONLY implementation wired in. It moves NXC_SANDBOX test credits only, via the
//!   NEXUS double-entry ledger; it never talks to a network, wallet, card or bank.
//! - `RealProviderStub` is a slot for a future licensed provider. It refuses every call. No real provider code
//!   exists in this repository.
//! - `REAL_PAYMENTS` is hard-locked OFF: `REAL_PAYMENTS_COMPILED_IN = false`, the env/config switch is refused
//!   at startup, and the runtime config endpoint refuses to turn it on.
//! - Gate G-LEGAL (docs/phase0/08_ACCEPTANCE_CRITERIA.md) is represented by `G_LEGAL`, a constant with no
//!   legal-review or owner-approval reference. It cannot be changed at runtime.
//! - KYC/AML are placeholders: `AmlScreen` only has `NotConfigured`, and any real-money path is blocked.
#![allow(dead_code)] // seam methods (authorize/payout/status) exist for a future provider; only some are called today
use serde_json::{json, Value};

pub const SANDBOX_CURRENCY: &str = "NXC_SANDBOX";

/// Compile-time lock. Switching this needs a code change, review and the G-LEGAL sign-off described in
/// docs/phase1/PAYMENTS_ACTIVATION_PREP.md. Nothing in the code reads it as `true`.
pub const REAL_PAYMENTS_COMPILED_IN: bool = false;

/// Gate G-LEGAL. Both references stay `None` until a written legal review and the owner's approval exist
/// and are recorded in the PR; even then, activation is a reviewed code change, not a runtime flag.
pub struct GLegal {
    pub legal_review_ref: Option<&'static str>,
    pub owner_approval_ref: Option<&'static str>,
}
impl GLegal {
    pub fn passed(&self) -> bool {
        REAL_PAYMENTS_COMPILED_IN && self.legal_review_ref.is_some() && self.owner_approval_ref.is_some()
    }
}
pub const G_LEGAL: GLegal = GLegal { legal_review_ref: None, owner_approval_ref: None };

#[derive(Debug, Clone, PartialEq)]
pub enum PayError {
    /// Real payments are hard-locked OFF (G-LEGAL unmet).
    RealPaymentsDisabled,
    /// Request is malformed for the provider.
    Invalid(String),
}

#[derive(Debug, Clone, PartialEq)]
pub enum ProviderStatus {
    /// Final, money (sandbox credits) moved.
    Settled,
    /// Not final yet (x402-style `settlement_pending`): the caller must reconcile, never re-post.
    Pending,
    Failed(String),
}

#[derive(Debug, Clone)]
pub struct Intent {
    pub task_id: String,
    pub currency: String,
    pub amount_micro: i64,
    pub fee_micro: i64,
}

#[derive(Debug, Clone)]
pub struct ProviderResult {
    pub status: ProviderStatus,
    pub external_ref: String,
}

/// The seam a licensed provider would implement later. Every call is audited by the caller (settlement.rs).
pub trait PaymentProvider: Send + Sync {
    fn name(&self) -> &'static str;
    fn is_real_money(&self) -> bool;
    fn quote(&self, i: &Intent) -> Result<Value, PayError>;
    fn authorize(&self, i: &Intent) -> Result<ProviderResult, PayError>;
    fn capture(&self, i: &Intent, pending: bool) -> Result<ProviderResult, PayError>;
    fn refund(&self, i: &Intent) -> Result<ProviderResult, PayError>;
    fn payout(&self, i: &Intent) -> Result<ProviderResult, PayError>;
    fn status(&self, external_ref: &str) -> Result<ProviderStatus, PayError>;
    /// Verify an inbound provider webhook. The simulated provider has no webhooks and rejects all of them.
    fn verify_webhook(&self, headers: &[(String, String)], body: &[u8]) -> Result<Value, PayError>;
}

pub struct SimulatedProvider;

impl SimulatedProvider {
    /// Deterministic reference so a retry of the same capture gets the same ref (idempotent).
    pub fn external_ref(op: &str, i: &Intent) -> String {
        format!("sim_{}_{}", op, &crate::canon::sha256_hex(format!("{}|{}|{}", op, i.task_id, i.amount_micro).as_bytes())[..16])
    }
    fn sandbox_only(i: &Intent) -> Result<(), PayError> {
        if i.currency != SANDBOX_CURRENCY { return Err(PayError::RealPaymentsDisabled); }
        if i.amount_micro <= 0 || i.fee_micro < 0 || i.fee_micro > i.amount_micro { return Err(PayError::Invalid("bad amounts".into())); }
        Ok(())
    }
}

impl PaymentProvider for SimulatedProvider {
    fn name(&self) -> &'static str { "simulated" }
    fn is_real_money(&self) -> bool { false }
    fn quote(&self, i: &Intent) -> Result<Value, PayError> {
        Self::sandbox_only(i)?;
        Ok(json!({"provider": "simulated", "currency": SANDBOX_CURRENCY, "amount_micro": i.amount_micro, "provider_fee_micro": 0}))
    }
    fn authorize(&self, i: &Intent) -> Result<ProviderResult, PayError> {
        Self::sandbox_only(i)?;
        Ok(ProviderResult { status: ProviderStatus::Settled, external_ref: Self::external_ref("auth", i) })
    }
    fn capture(&self, i: &Intent, pending: bool) -> Result<ProviderResult, PayError> {
        Self::sandbox_only(i)?;
        let status = if pending { ProviderStatus::Pending } else { ProviderStatus::Settled };
        Ok(ProviderResult { status, external_ref: Self::external_ref("capture", i) })
    }
    fn refund(&self, i: &Intent) -> Result<ProviderResult, PayError> {
        Self::sandbox_only(i)?;
        Ok(ProviderResult { status: ProviderStatus::Settled, external_ref: Self::external_ref("refund", i) })
    }
    fn payout(&self, i: &Intent) -> Result<ProviderResult, PayError> {
        Self::sandbox_only(i)?;
        Ok(ProviderResult { status: ProviderStatus::Settled, external_ref: Self::external_ref("payout", i) })
    }
    fn status(&self, external_ref: &str) -> Result<ProviderStatus, PayError> {
        if external_ref.starts_with("sim_") { Ok(ProviderStatus::Settled) } else { Err(PayError::Invalid("unknown ref".into())) }
    }
    fn verify_webhook(&self, _h: &[(String, String)], _b: &[u8]) -> Result<Value, PayError> {
        Err(PayError::Invalid("the simulated provider sends no webhooks".into()))
    }
}

/// Placeholder slot for a future licensed provider. Refuses everything; holds no keys, URLs or accounts.
pub struct RealProviderStub;

impl PaymentProvider for RealProviderStub {
    fn name(&self) -> &'static str { "real_provider_stub" }
    fn is_real_money(&self) -> bool { true }
    fn quote(&self, _: &Intent) -> Result<Value, PayError> { Err(PayError::RealPaymentsDisabled) }
    fn authorize(&self, _: &Intent) -> Result<ProviderResult, PayError> { Err(PayError::RealPaymentsDisabled) }
    fn capture(&self, _: &Intent, _: bool) -> Result<ProviderResult, PayError> { Err(PayError::RealPaymentsDisabled) }
    fn refund(&self, _: &Intent) -> Result<ProviderResult, PayError> { Err(PayError::RealPaymentsDisabled) }
    fn payout(&self, _: &Intent) -> Result<ProviderResult, PayError> { Err(PayError::RealPaymentsDisabled) }
    fn status(&self, _: &str) -> Result<ProviderStatus, PayError> { Err(PayError::RealPaymentsDisabled) }
    fn verify_webhook(&self, _: &[(String, String)], _: &[u8]) -> Result<Value, PayError> { Err(PayError::RealPaymentsDisabled) }
}

/// Provider selection. Anything other than "simulated" resolves to the refusing stub while G-LEGAL is unmet.
pub fn provider_for(name: &str) -> Box<dyn PaymentProvider> {
    if name == "simulated" { Box::new(SimulatedProvider) } else { Box::new(RealProviderStub) }
}

/// AML screening seam. Only `NotConfigured` exists; it blocks every real-money path.
pub trait AmlScreen: Send + Sync {
    fn screen(&self, org_id: &str) -> &'static str;
}
pub struct AmlNotConfigured;
impl AmlScreen for AmlNotConfigured {
    fn screen(&self, _org_id: &str) -> &'static str { "not_configured" }
}

/// Real-money caps. Defaults are 0 everywhere and must stay 0 while G-LEGAL is unmet (startup refuses otherwise).
#[derive(Debug, Clone, PartialEq)]
pub struct RealMoneyCaps {
    pub currency: Option<String>,
    pub per_task_micro: i64,
    pub daily_micro: i64,
    pub monthly_micro: i64,
    pub per_org_monthly_micro: i64,
}
impl RealMoneyCaps {
    pub fn all_zero(&self) -> bool { self.per_task_micro == 0 && self.daily_micro == 0 && self.monthly_micro == 0 && self.per_org_monthly_micro == 0 }
    pub fn to_json(&self) -> Value {
        json!({"currency": self.currency, "per_task_micro": self.per_task_micro, "daily_micro": self.daily_micro,
               "monthly_micro": self.monthly_micro, "per_org_monthly_micro": self.per_org_monthly_micro})
    }
}

#[derive(Debug, Clone)]
pub struct PaymentsConfig {
    pub provider: String,
    pub real_payments: bool,
    pub caps: RealMoneyCaps,
    pub source: String,
}

pub const DEFAULT_CONFIG: &str = include_str!("../config/payments.json");

fn truthy(v: &str) -> bool { matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on") }

/// Parse and validate the payments config. Any attempt to turn real payments on, pick a non-simulated
/// provider, or set a non-zero real-money cap is refused while G-LEGAL is unmet.
pub fn load_config(text: &str, source: &str, env_real_payments: Option<&str>) -> Result<PaymentsConfig, String> {
    if let Some(v) = env_real_payments {
        if truthy(v) { return Err("NEXUS_REAL_PAYMENTS is hard-locked OFF (gate G-LEGAL unmet); refusing to start".into()); }
    }
    let v: Value = serde_json::from_str(text).map_err(|e| format!("payments config {} is not JSON: {}", source, e))?;
    let real = v["real_payments"]["enabled"].as_bool().ok_or("payments config: real_payments.enabled (bool) is required")?;
    if real { return Err("real_payments.enabled=true is refused: REAL_PAYMENTS is hard-locked OFF (gate G-LEGAL unmet)".into()); }
    let provider = v["provider"].as_str().unwrap_or("simulated").to_string();
    if provider != "simulated" { return Err(format!("provider `{}` is refused: only `simulated` exists while G-LEGAL is unmet", provider)); }
    let c = &v["real_money_caps"];
    let num = |k: &str| -> Result<i64, String> { c[k].as_i64().filter(|x| *x >= 0).ok_or(format!("real_money_caps.{} must be an integer >= 0", k)) };
    let caps = RealMoneyCaps {
        currency: c["currency"].as_str().map(|s| s.to_string()),
        per_task_micro: num("per_task_micro")?,
        daily_micro: num("daily_micro")?,
        monthly_micro: num("monthly_micro")?,
        per_org_monthly_micro: num("per_org_monthly_micro")?,
    };
    if !caps.all_zero() { return Err("real_money_caps must all be 0 while G-LEGAL is unmet; refusing to start".into()); }
    Ok(PaymentsConfig { provider, real_payments: false, caps, source: source.to_string() })
}

/// Placeholder fee: flat 5% (500 bps) of the quoted price in sandbox credits, floored (hypothesis, not a price).
pub fn fee_for(amount_micro: i64, fee_bps: i64) -> i64 { amount_micro * fee_bps / 10_000 }

/// Every reason a real-money operation is blocked right now. Never empty while G-LEGAL is unmet.
pub fn real_money_blockers(cfg: &PaymentsConfig, org_kyc: &str, aml: &dyn AmlScreen, org_id: &str, amount_micro: i64) -> Vec<&'static str> {
    let mut b = vec![];
    if !REAL_PAYMENTS_COMPILED_IN || !cfg.real_payments { b.push("real_payments_locked_off"); }
    if !G_LEGAL.passed() { b.push("g_legal_unmet"); }
    if org_kyc != "verified" { b.push("kyc_not_verified"); }
    if aml.screen(org_id) != "clear" { b.push("aml_not_configured"); }
    if cfg.caps.per_task_micro < amount_micro || cfg.caps.all_zero() { b.push("real_money_cap_zero"); }
    if cfg.provider == "simulated" { b.push("no_real_provider"); }
    b
}

/// One line of a provider statement (simulated now; a real provider's export later).
#[derive(Debug, Clone, PartialEq)]
pub struct StatementLine { pub external_ref: String, pub task_id: String, pub amount_micro: i64, pub currency: String }

/// Compare internal settled records with a provider statement. Pure function: it flags, it never fixes.
pub fn reconcile(internal: &[StatementLine], statement: &[StatementLine]) -> (usize, Vec<Value>) {
    let mut matched = 0;
    let mut items = vec![];
    for s in statement {
        match internal.iter().find(|i| i.external_ref == s.external_ref) {
            None => items.push(json!({"kind": "missing_in_ledger", "external_ref": s.external_ref, "statement_amount_micro": s.amount_micro})),
            Some(i) if i.currency != s.currency => items.push(json!({"kind": "currency_mismatch", "external_ref": s.external_ref, "ledger": i.currency, "statement": s.currency})),
            Some(i) if i.amount_micro != s.amount_micro || i.task_id != s.task_id => items.push(json!({"kind": "amount_or_task_mismatch", "external_ref": s.external_ref,
                "ledger_amount_micro": i.amount_micro, "statement_amount_micro": s.amount_micro, "ledger_task": i.task_id, "statement_task": s.task_id})),
            Some(_) => matched += 1,
        }
    }
    for i in internal {
        if !statement.iter().any(|s| s.external_ref == i.external_ref) {
            items.push(json!({"kind": "missing_in_statement", "external_ref": i.external_ref, "ledger_amount_micro": i.amount_micro}));
        }
    }
    (matched, items)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn intent(cur: &str) -> Intent { Intent { task_id: "t1".into(), currency: cur.into(), amount_micro: 3_000_000, fee_micro: 150_000 } }
    fn cfg() -> PaymentsConfig { load_config(DEFAULT_CONFIG, "default", None).unwrap() }

    #[test]
    fn real_payments_locked_and_g_legal_unmet() {
        assert!(!REAL_PAYMENTS_COMPILED_IN);
        assert!(!G_LEGAL.passed());
        let c = cfg();
        assert!(!c.real_payments && c.caps.all_zero() && c.provider == "simulated");
    }

    #[test]
    fn config_refuses_every_way_of_switching_on() {
        assert!(load_config(DEFAULT_CONFIG, "d", Some("1")).is_err());
        assert!(load_config(DEFAULT_CONFIG, "d", Some("true")).is_err());
        assert!(load_config(DEFAULT_CONFIG, "d", Some("0")).is_ok());
        let on = DEFAULT_CONFIG.replace("\"enabled\": false", "\"enabled\": true");
        assert!(on != DEFAULT_CONFIG && load_config(&on, "d", None).is_err());
        let cap = DEFAULT_CONFIG.replace("\"per_task_micro\": 0", "\"per_task_micro\": 100");
        assert!(cap != DEFAULT_CONFIG && load_config(&cap, "d", None).is_err());
        let prov = DEFAULT_CONFIG.replace("\"provider\": \"simulated\"", "\"provider\": \"stripe\"");
        assert!(prov != DEFAULT_CONFIG && load_config(&prov, "d", None).is_err());
    }

    #[test]
    fn stub_refuses_everything_and_selection_falls_back() {
        let s = RealProviderStub;
        let i = intent("USD");
        assert_eq!(s.quote(&i), Err(PayError::RealPaymentsDisabled));
        assert!(matches!(s.capture(&i, false), Err(PayError::RealPaymentsDisabled)));
        assert!(matches!(s.refund(&i), Err(PayError::RealPaymentsDisabled)));
        assert!(matches!(s.payout(&i), Err(PayError::RealPaymentsDisabled)));
        assert!(matches!(s.verify_webhook(&[], b""), Err(PayError::RealPaymentsDisabled)));
        assert_eq!(provider_for("stripe").name(), "real_provider_stub");
        assert_eq!(provider_for("simulated").name(), "simulated");
    }

    #[test]
    fn simulated_provider_is_sandbox_only_and_idempotent() {
        let p = SimulatedProvider;
        assert!(matches!(p.capture(&intent("USD"), false), Err(PayError::RealPaymentsDisabled)));
        let a = p.capture(&intent("NXC_SANDBOX"), false).unwrap();
        let b = p.capture(&intent("NXC_SANDBOX"), true).unwrap();
        assert_eq!(a.external_ref, b.external_ref);
        assert_eq!(a.status, ProviderStatus::Settled);
        assert_eq!(b.status, ProviderStatus::Pending);
        assert!(p.verify_webhook(&[], b"{}").is_err());
    }

    #[test]
    fn fee_arithmetic() {
        assert_eq!(fee_for(3_000_000, 500), 150_000);
        assert_eq!(fee_for(1_234_567, 500), 61_728);
        assert_eq!(1_234_567 - fee_for(1_234_567, 500), 1_172_839);
    }

    #[test]
    fn real_money_always_blocked() {
        let b = real_money_blockers(&cfg(), "verified", &AmlNotConfigured, "o", 1);
        for k in ["real_payments_locked_off", "g_legal_unmet", "aml_not_configured", "real_money_cap_zero", "no_real_provider"] { assert!(b.contains(&k), "{}", k); }
        assert!(real_money_blockers(&cfg(), "not_configured", &AmlNotConfigured, "o", 1).contains(&"kyc_not_verified"));
    }

    #[test]
    fn reconcile_flags_never_fixes() {
        let l = |r: &str, t: &str, a: i64| StatementLine { external_ref: r.into(), task_id: t.into(), amount_micro: a, currency: "NXC_SANDBOX".into() };
        let internal = vec![l("r1", "t1", 3), l("r2", "t2", 5)];
        let (m, items) = reconcile(&internal, &internal.clone());
        assert_eq!((m, items.len()), (2, 0));
        let stmt = vec![l("r1", "t1", 4), l("r9", "t9", 1)];
        let (m, items) = reconcile(&internal, &stmt);
        let kinds: Vec<_> = items.iter().map(|i| i["kind"].as_str().unwrap().to_string()).collect();
        assert_eq!(m, 0);
        assert_eq!(kinds, vec!["amount_or_task_mismatch", "missing_in_ledger", "missing_in_statement"]);
    }
}
