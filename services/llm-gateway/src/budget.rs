//! Tenant hard $ budget (M5). Same SoR axis as `BillingStore` usage/cost aggregation.
//! Config keys mirror LiteLLM: `max_budget` + `budget_duration` (`30d`/`1h`/…).
//! Over-budget → HTTP 402 `budget_exceeded` before provider call (distinct from 429 rate_limited).

use crate::BillingStore;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// Parsed per-tenant (or default) hard budget policy.
#[derive(Debug, Clone)]
pub struct BudgetPolicy {
    pub max_budget: f64,
    pub budget_duration_ms: u64,
    /// Original duration token for API responses (`"30d"`, `"1h"`, …).
    pub budget_duration: String,
}

/// Process-local tenant budget book. Lab/CI SoR shares `BillingStore` entries + timestamps.
pub struct TenantBudgetBook {
    default: Option<BudgetPolicy>,
    tenants: Mutex<HashMap<String, BudgetPolicy>>,
    now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
}

#[derive(Debug, Clone)]
pub struct BudgetExceeded {
    pub cost_usd: f64,
    pub max_budget: f64,
    pub budget_duration: String,
}

impl TenantBudgetBook {
    pub fn new(
        default: Option<BudgetPolicy>,
        now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        Self {
            default,
            tenants: Mutex::new(HashMap::new()),
            now_ms,
        }
    }

    pub fn now_ms(&self) -> u64 {
        (self.now_ms)()
    }

    pub fn set_tenant(&self, tenant_id: &str, policy: BudgetPolicy) {
        self.tenants
            .lock()
            .unwrap()
            .insert(tenant_id.to_string(), policy);
    }

    pub fn policy_for(&self, tenant_id: &str) -> Option<BudgetPolicy> {
        self.tenants
            .lock()
            .unwrap()
            .get(tenant_id)
            .cloned()
            .or_else(|| self.default.clone())
    }

    /// `Some(BudgetExceeded)` when spend in the active window is ≥ `max_budget`.
    pub fn check_exceeded(
        &self,
        tenant_id: &str,
        billing: &BillingStore,
    ) -> Option<BudgetExceeded> {
        let policy = self.policy_for(tenant_id)?;
        if !(policy.max_budget.is_finite() && policy.max_budget > 0.0) {
            return None;
        }
        let now = self.now_ms();
        let from = now.saturating_sub(policy.budget_duration_ms);
        let cost_usd = billing.cost_usd_since(tenant_id, from);
        if cost_usd + f64::EPSILON >= policy.max_budget {
            Some(BudgetExceeded {
                cost_usd,
                max_budget: policy.max_budget,
                budget_duration: policy.budget_duration.clone(),
            })
        } else {
            None
        }
    }
}

/// Parse LiteLLM-style duration: `Ns|Nm|Nh|Nd` (seconds/minutes/hours/days).
pub fn parse_budget_duration(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let (num, unit) = s.split_at(s.len().saturating_sub(1));
    let n: u64 = num.parse().ok()?;
    let mult = match unit {
        "s" | "S" => 1_000u64,
        "m" | "M" => 60_000,
        "h" | "H" => 3_600_000,
        "d" | "D" => 86_400_000,
        _ => return None,
    };
    Some(n.saturating_mul(mult).max(1))
}

pub fn policy_from_json(obj: &Value) -> Option<BudgetPolicy> {
    let max_budget = obj.get("max_budget")?.as_f64()?;
    let budget_duration = obj
        .get("budget_duration")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let budget_duration_ms = parse_budget_duration(&budget_duration)?;
    if !(max_budget.is_finite() && max_budget > 0.0) {
        return None;
    }
    Some(BudgetPolicy {
        max_budget,
        budget_duration_ms,
        budget_duration,
    })
}

/// Load optional top-level `budget` from providers.json.
pub fn budget_book_from_providers_json(
    raw: &str,
    now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
) -> TenantBudgetBook {
    let parsed: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    let budget = parsed.get("budget");
    let default = budget.and_then(policy_from_json);
    let book = TenantBudgetBook::new(default, now_ms);
    if let Some(tenants) = budget.and_then(|b| b.get("tenants")).and_then(|t| t.as_object()) {
        for (tid, cfg) in tenants {
            if let Some(p) = policy_from_json(cfg) {
                book.set_tenant(tid, p);
            }
        }
    }
    book
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn parse_duration_units() {
        assert_eq!(parse_budget_duration("30d"), Some(30 * 86_400_000));
        assert_eq!(parse_budget_duration("1h"), Some(3_600_000));
        assert_eq!(parse_budget_duration("15m"), Some(15 * 60_000));
        assert_eq!(parse_budget_duration("2s"), Some(2_000));
        assert_eq!(parse_budget_duration(""), None);
        assert_eq!(parse_budget_duration("x"), None);
    }

    #[test]
    fn policy_json_and_tenants() {
        let raw = r#"{
          "budget": {
            "max_budget": 10.0,
            "budget_duration": "30d",
            "tenants": { "t1": { "max_budget": 1.5, "budget_duration": "1d" } }
          }
        }"#;
        let book = budget_book_from_providers_json(raw, Arc::new(|| 0));
        let def = book.policy_for("other").unwrap();
        assert!((def.max_budget - 10.0).abs() < f64::EPSILON);
        assert_eq!(def.budget_duration, "30d");
        let t1 = book.policy_for("t1").unwrap();
        assert!((t1.max_budget - 1.5).abs() < f64::EPSILON);
        assert_eq!(t1.budget_duration_ms, 86_400_000);
    }
}
