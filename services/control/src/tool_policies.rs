//! Effective tool approval policy (deploy/docs/hitl-approval.md §3.2 · §3.4).
//! Node parity: `tool-policies.js` · shared cases: `testdata/tool-policies.cases.json`.

use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

/// Rows of one tenant (GUC-scoped) that can apply to this server version.
pub const SELECT_TOOL_POLICIES_SQL: &str = "SELECT version, tool, mode, risk, timeout_s, approver \
           FROM control_tool_policies \
          WHERE tenant_id = $1::uuid \
            AND server = $2 \
            AND (version IS NULL OR version = $3)";

const MODES: &[&str] = &["auto", "required", "deny"];
const RISKS: &[&str] = &["low", "medium", "high", "critical"];

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

/// A value outside the list ranks strictest.
fn rank(list: &[&str], v: &str) -> usize {
    list.iter().position(|m| *m == v).unwrap_or(list.len() - 1)
}

/// Inside one tenant: the tool's own row beats `*`, then the exact version beats "every version".
fn pick<'a>(rows: &'a [Value], tool: &str) -> Option<&'a Value> {
    rows.iter()
        .filter(|r| text(r, "tool") == tool || text(r, "tool") == "*")
        .max_by_key(|r| (text(r, "tool") == tool, r["version"].is_string()))
}

fn strictest(rows: &[&Value]) -> Value {
    let mode = rows.iter().map(|r| rank(MODES, text(r, "mode"))).max().unwrap_or(0);
    let risk = rows.iter().map(|r| rank(RISKS, text(r, "risk"))).max().unwrap_or(0);
    let timeout = rows
        .iter()
        .filter(|r| rank(MODES, text(r, "mode")) == mode)
        .filter_map(|r| r["timeout_s"].as_i64())
        .min()
        .unwrap_or(60);
    json!({"mode": MODES[mode], "risk": RISKS[risk], "timeout_s": timeout, "approver": "self"})
}

/// Per-tool effective policy: the strictest of the caller tenant and the platform.
pub fn compose(tenant: &[Value], platform: &[Value]) -> Value {
    let names: BTreeSet<&str> = tenant.iter().chain(platform).map(|r| text(r, "tool")).collect();
    let tools: Map<String, Value> = names
        .into_iter()
        .map(|t| {
            let hits: Vec<&Value> = [pick(tenant, t), pick(platform, t)].into_iter().flatten().collect();
            (t.to_string(), strictest(&hits))
        })
        .collect();
    json!({"status": "ok", "default": {"mode": "auto"}, "tools": tools})
}

/// The policy could not be read. Consumers refuse every tool of the server.
pub fn unavailable() -> Value {
    json!({"status": "unavailable"})
}

/// Adds `tool_policies` to a successful `kind=mcp` resolve response.
pub fn attach(done: &mut Value, policies: Value) {
    if done["type"] == "control.resolve.done" {
        done["tool_policies"] = policies;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_cases() {
        let f: Value =
            serde_json::from_str(include_str!("../testdata/tool-policies.cases.json")).unwrap();
        for c in f["cases"].as_array().unwrap() {
            let out = compose(c["tenant"].as_array().unwrap(), c["platform"].as_array().unwrap());
            assert_eq!(out["status"], "ok");
            assert_eq!(out["default"]["mode"], "auto");
            assert_eq!(out["tools"], c["expect"], "{}", c["name"]);
        }
    }
}
